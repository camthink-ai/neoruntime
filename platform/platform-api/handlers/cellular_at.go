package handlers

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"aipc/platform/common/logger"
	"golang.org/x/sys/unix"
)

// AT transport + modem config helpers (usbnet / RAT).
// All device/iface/dialer names come from CellularHWProfile via setCellularProbePrefs.

var (
	atCacheMu  sync.Mutex
	atCache    modemIdentity
	atCacheTTL = 20 * time.Second
	atPortMu   sync.Mutex
	lastATPort string

	cellularProbePrefsMu sync.RWMutex
	cellularPrefs        cellularProbePrefs
)

type cellularProbePrefs struct {
	preferredATPorts []string
	atPortGlob       string
	controlGlobs     []string
	netIfaces        []string
	sysfsNet         string
	dialerNames      []string
}

func setCellularProbePrefs(hw *CellularHWProfile) {
	var prefs cellularProbePrefs
	if hw != nil {
		prefs.preferredATPorts = append([]string(nil), hw.AT.Ports...)
		prefs.atPortGlob = hw.AT.PortGlob
		prefs.controlGlobs = append([]string(nil), hw.Control.Globs...)
		prefs.netIfaces = append([]string(nil), hw.Net.Ifaces...)
		prefs.sysfsNet = hw.Paths.SysfsNet
		prefs.dialerNames = hw.dialerBasenames()
	}
	cellularProbePrefsMu.Lock()
	cellularPrefs = prefs
	cellularProbePrefsMu.Unlock()
}

// Take a consistent copy before probing so profile replacement neither races
// with readers nor holds the configuration lock across device/process I/O.
func getCellularProbePrefs() cellularProbePrefs {
	cellularProbePrefsMu.RLock()
	defer cellularProbePrefsMu.RUnlock()
	prefs := cellularPrefs
	prefs.preferredATPorts = append([]string(nil), prefs.preferredATPorts...)
	prefs.controlGlobs = append([]string(nil), prefs.controlGlobs...)
	prefs.netIfaces = append([]string(nil), prefs.netIfaces...)
	prefs.dialerNames = append([]string(nil), prefs.dialerNames...)
	return prefs
}

func anyDialerRunning(command func(string, ...string) *exec.Cmd) bool {
	if command == nil {
		return false
	}
	for _, name := range getCellularProbePrefs().dialerNames {
		if command("pgrep", "-x", name).Run() == nil {
			return true
		}
	}
	return false
}

func clearATCache() {
	atCacheMu.Lock()
	atCache = modemIdentity{}
	atCacheMu.Unlock()
}

func lockATPort(wait time.Duration) bool {
	deadline := time.Now().Add(wait)
	for {
		if atPortMu.TryLock() {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(40 * time.Millisecond)
	}
}

func listATPortCandidates() []string {
	prefs := getCellularProbePrefs()
	var candidates []string
	seen := map[string]bool{}
	for _, p := range prefs.preferredATPorts {
		if st, err := os.Stat(p); err == nil && st.Mode()&os.ModeCharDevice != 0 {
			candidates = append(candidates, p)
			seen[p] = true
		}
	}
	if prefs.atPortGlob != "" {
		matches, _ := filepath.Glob(prefs.atPortGlob)
		for _, m := range matches {
			if !seen[m] {
				candidates = append(candidates, m)
				seen[m] = true
			}
		}
	}
	return candidates
}

func findATPort() string {
	candidates := listATPortCandidates()
	if last := lastATPort; last != "" {
		ordered := make([]string, 0, len(candidates)+1)
		ordered = append(ordered, last)
		for _, p := range candidates {
			if p != last {
				ordered = append(ordered, p)
			}
		}
		candidates = ordered
	}
	for _, p := range candidates {
		if raw, err := atExchangeWait(p, []string{"AT"}, 120*time.Millisecond, 120*time.Millisecond); err == nil && strings.Contains(raw, "OK") {
			lastATPort = p
			return p
		}
	}
	lastATPort = ""
	return ""
}

func atExchange(port string, cmds []string, perCmd time.Duration) (string, error) {
	return atExchangeWait(port, cmds, perCmd, 4*time.Second)
}

func atExchangeWait(port string, cmds []string, perCmd, lockWait time.Duration) (string, error) {
	deadline := time.Now().Add(lockWait)
	var fd int
	var err error
	for {
		fd, err = unix.Open(port, unix.O_RDWR|unix.O_NOCTTY|unix.O_NONBLOCK, 0)
		if err == nil {
			if err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err == nil {
				break
			}
			_ = unix.Close(fd)
		}
		if time.Now().After(deadline) {
			if err == nil {
				err = fmt.Errorf("resource temporarily unavailable")
			}
			return "", err
		}
		time.Sleep(80 * time.Millisecond)
	}
	owned := true
	defer func() {
		if owned {
			_ = unix.Close(fd)
		}
	}()
	defer unix.Flock(fd, unix.LOCK_UN)

	if err := setTTYRaw115200(fd); err != nil {
		return "", err
	}
	flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
	if err == nil {
		_, _ = unix.FcntlInt(uintptr(fd), unix.F_SETFL, flags&^unix.O_NONBLOCK)
	}

	f := os.NewFile(uintptr(fd), port)
	owned = false // f.Close owns the fd
	defer f.Close()

	_ = drainAT(f, 40*time.Millisecond)

	var b strings.Builder
	for _, cmd := range cmds {
		_ = drainAT(f, 15*time.Millisecond)
		if _, err := f.Write([]byte(cmd + "\r")); err != nil {
			return b.String(), err
		}
		// Synthetic command marker: parsers section replies when ATE0 hides echo.
		b.WriteString(cmd)
		b.WriteByte('\n')
		b.WriteString(readATUntil(f, perCmd))
		b.WriteByte('\n')
	}
	return b.String(), nil
}

func setTTYRaw115200(fd int) error {
	var t unix.Termios
	if err := unix.IoctlSetTermios(fd, unix.TCGETS, &t); err != nil {
		return err
	}
	t.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP |
		unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON
	t.Oflag &^= unix.OPOST
	t.Lflag &^= unix.ECHO | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
	t.Cflag &^= unix.CSIZE | unix.PARENB | unix.CBAUD
	t.Cflag |= unix.CS8 | unix.CREAD | unix.CLOCAL | unix.B115200
	t.Ispeed = unix.B115200
	t.Ospeed = unix.B115200
	t.Cc[unix.VMIN] = 0
	t.Cc[unix.VTIME] = 1
	return unix.IoctlSetTermios(fd, unix.TCSETS, &t)
}

func drainAT(f *os.File, d time.Duration) error {
	deadline := time.Now().Add(d)
	buf := make([]byte, 256)
	for time.Now().Before(deadline) {
		_ = f.SetReadDeadline(time.Now().Add(15 * time.Millisecond))
		n, err := f.Read(buf)
		if n == 0 || err != nil {
			return nil
		}
	}
	return nil
}

func readATUntil(f *os.File, d time.Duration) string {
	deadline := time.Now().Add(d)
	var b strings.Builder
	buf := make([]byte, 256)
	for time.Now().Before(deadline) {
		_ = f.SetReadDeadline(time.Now().Add(40 * time.Millisecond))
		n, err := f.Read(buf)
		if n > 0 {
			b.Write(buf[:n])
			s := b.String()
			if strings.Contains(s, "OK") || strings.Contains(s, "ERROR") {
				break
			}
			continue
		}
		if err != nil && !os.IsTimeout(err) {
			break
		}
	}
	return b.String()
}
func usbnetATCode(mode string) (int, error) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "qmi":
		return 0, nil
	case "ecm":
		return 1, nil
	case "mbim":
		return 2, nil
	default:
		return -1, fmt.Errorf("unsupported usbnet %q", mode)
	}
}

// probeUsbnetDriver maps the live USB net driver to qmi|mbim|ecm.
func probeUsbnetDriver() string {
	prefs := getCellularProbePrefs()
	if prefs.sysfsNet == "" || len(prefs.netIfaces) == 0 {
		return ""
	}
	for _, iface := range prefs.netIfaces {
		link, err := os.Readlink(filepath.Join(prefs.sysfsNet, iface, "device/driver"))
		if err != nil {
			continue
		}
		switch filepath.Base(link) {
		case "qmi_wwan":
			return "qmi"
		case "cdc_mbim":
			return "mbim"
		case "cdc_ether", "rndis_host":
			return "ecm"
		}
	}
	return ""
}

func waitForATPort(d time.Duration) bool {
	probe := func() bool {
		if !lockATPort(120 * time.Millisecond) {
			return false
		}
		defer atPortMu.Unlock()
		return findATPort() != ""
	}
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if probe() {
			return true
		}
		time.Sleep(300 * time.Millisecond)
	}
	return probe()
}

func waitUsbnetTransition(oldMode, want string, d time.Duration) bool {
	want = strings.ToLower(strings.TrimSpace(want))
	oldMode = strings.ToLower(strings.TrimSpace(oldMode))
	deadline := time.Now().Add(d)
	seenDrop := oldMode == "" || oldMode == want
	for time.Now().Before(deadline) {
		live := probeUsbnetDriver()
		if !seenDrop {
			if live == "" || live != oldMode {
				seenDrop = true
				logger.Info("cellular: usbnet transition: left %s (now %q)", oldMode, live)
			}
		} else if live == want {
			logger.Info("cellular: usbnet transition: %s active", want)
			return true
		}
		time.Sleep(300 * time.Millisecond)
	}
	live := probeUsbnetDriver()
	ok := live == want
	if !ok {
		logger.Warn("cellular: usbnet transition timeout want=%s live=%q", want, live)
	}
	return ok
}

func networkModeATCode(mode string) (int, error) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "", "auto":
		return 0, nil
	case "wcdma":
		return 2, nil
	case "lte":
		return 3, nil
	default:
		return -1, fmt.Errorf("unsupported network_mode %q", mode)
	}
}

func (h *CellularHandler) applyModemPrefs(cfg CellularConfig) error {
	scan, err := networkModeATCode(cfg.NetworkMode)
	if err != nil {
		return err
	}
	roam := 2 // disable
	if roamingEnabled(cfg) {
		roam = 1 // enable
	}

	atPortMu.Lock()
	defer atPortMu.Unlock()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !anyDialerRunning(h.command) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)

	settle := time.Now().Add(30 * time.Second)
	var port string
	for {
		port = findATPort()
		if port != "" {
			break
		}
		if time.Now().After(settle) {
			return fmt.Errorf("no AT port available")
		}
		time.Sleep(250 * time.Millisecond)
	}

	cmds := []string{
		fmt.Sprintf(`AT+QCFG="nwscanmode",%d`, scan),
		fmt.Sprintf(`AT+QCFG="roamservice",%d`, roam),
	}
	if pin := strings.TrimSpace(cfg.PIN); pin != "" {
		cmds = append(cmds, fmt.Sprintf(`AT+CPIN="%s"`, pin))
	}
	raw, err := atExchange(port, cmds, 1200*time.Millisecond)
	if err != nil {
		return err
	}
	if !strings.Contains(raw, "OK") {
		return fmt.Errorf("modem rejected network prefs (%s)", strings.TrimSpace(raw))
	}

	if _, err := atExchange(port, []string{"AT+CFUN=4"}, 3*time.Second); err != nil {
		logger.Warn("cellular: CFUN=4 before band/mbn: %v", err)
		if _, err := atExchange(port, []string{"AT+CFUN=0"}, 3*time.Second); err != nil {
			logger.Warn("cellular: CFUN=0 fallback: %v", err)
		}
	}
	time.Sleep(1500 * time.Millisecond)

	if bands := strings.TrimSpace(cfg.LTEBands); bands != "" {
		bandCmd, err := h.buildLTEBandAT(port, bands)
		if err != nil {
			return err
		}
		bandRaw, err := atExchange(port, []string{bandCmd}, 1200*time.Millisecond)
		if err != nil {
			return fmt.Errorf("lte_bands apply: %w", err)
		}
		if !strings.Contains(bandRaw, "OK") || strings.Contains(bandRaw, "ERROR") {
			return fmt.Errorf("lte_bands rejected (%s)", strings.TrimSpace(bandRaw))
		}
	}
	if err := h.applyMBNPreference(port, cfg.MBN); err != nil {
		return err
	}

	if _, err := atExchange(port, []string{"AT+CFUN=1"}, 3*time.Second); err != nil {
		logger.Warn("cellular: CFUN=1 after prefs: %v", err)
	}
	time.Sleep(2 * time.Second)
	if err := h.applyPLMNPreference(port, cfg.PLMN); err != nil {
		logger.Warn("cellular: PLMN apply: %v", err)
	}
	clearATCache()
	logger.Info("cellular: applied network_mode=%s roaming=%v plmn=%q lte_bands=%q mbn=%q",
		cfg.NetworkMode, roamingEnabled(cfg), cfg.PLMN, cfg.LTEBands, cfg.MBN)
	time.Sleep(1 * time.Second)
	return nil
}

func (h *CellularHandler) buildLTEBandAT(port, bands string) (string, error) {
	parsed, err := parseLTEBands(bands)
	if err != nil {
		return "", err
	}
	gsm, tds := "0", "0"
	if raw, err := atExchange(port, []string{`AT+QCFG="band"`}, 800*time.Millisecond); err == nil {
		if g, _, t, ok := parseQCFGBandTriple(raw); ok {
			gsm, tds = g, t
		}
	}
	lte := lteBandMaskHex(parsed)
	return fmt.Sprintf(`AT+QCFG="band",%s,%s,%s`, gsm, lte, tds), nil
}

func (h *CellularHandler) applyPLMNPreference(port, plmn string) error {
	plmn = strings.TrimSpace(plmn)
	if plmn == "" {
		if raw, err := atExchange(port, []string{"AT+COPS?"}, 2*time.Second); err == nil {
			if strings.Contains(raw, "+COPS: 0") {
				return nil
			}
		}
		for _, cmd := range []string{"AT+COPS=0", "AT+COPS=0,0", "AT+COPS=2"} {
			raw, err := atExchange(port, []string{cmd}, 8*time.Second)
			if err != nil {
				continue
			}
			if strings.Contains(raw, "OK") && !strings.Contains(raw, "ERROR") {
				if cmd == "AT+COPS=2" {
					_, _ = atExchange(port, []string{"AT+COPS=0"}, 8*time.Second)
				}
				return nil
			}
		}
		return fmt.Errorf("COPS auto rejected")
	}
	_, _ = atExchange(port, []string{"AT+COPS=3,2"}, 2*time.Second)
	cmd := fmt.Sprintf(`AT+COPS=1,2,"%s"`, plmn)
	raw, err := atExchange(port, []string{cmd}, 8*time.Second)
	if err != nil {
		return err
	}
	if !strings.Contains(raw, "OK") || strings.Contains(raw, "ERROR") {
		return fmt.Errorf("COPS rejected (%s)", strings.TrimSpace(raw))
	}
	return nil
}

func (h *CellularHandler) applyMBNPreference(port, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		raw, err := atExchange(port, []string{`AT+QMBNCFG="AutoSel",1`}, 800*time.Millisecond)
		if err != nil {
			return err
		}
		if strings.Contains(raw, "ERROR") {
			logger.Info("cellular: QMBNCFG AutoSel unsupported/rejected")
		}
		return nil
	}
	if _, err := atExchange(port, []string{`AT+QMBNCFG="AutoSel",0`}, 800*time.Millisecond); err != nil {
		logger.Warn("cellular: QMBNCFG AutoSel=0: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	raw, err := atExchange(port, []string{fmt.Sprintf(`AT+QMBNCFG="Select","%s"`, name)}, 60*time.Second)
	if err == nil && strings.Contains(raw, "OK") && !strings.Contains(raw, "ERROR") {
		return nil
	}
	for i := 0; i < 12; i++ {
		time.Sleep(time.Second)
		listRaw, listErr := atExchange(port, []string{`AT+QMBNCFG="List"`}, 5*time.Second)
		if listErr != nil {
			continue
		}
		for _, e := range parseMBNList(listRaw) {
			if e.Name == name && e.Selected {
				return nil
			}
		}
	}
	if err != nil {
		return fmt.Errorf("MBN select %q: %w", name, err)
	}
	return fmt.Errorf("MBN select %q rejected (%s)", name, strings.TrimSpace(raw))
}

// usbnetNeedsReconcile reports whether live USB net driver differs from the
// desired config mode. Empty live (iface not up yet) is not a mismatch.
func usbnetNeedsReconcile(want, live string) bool {
	want = strings.ToLower(strings.TrimSpace(want))
	live = strings.ToLower(strings.TrimSpace(live))
	if want == "" || live == "" {
		return false
	}
	return live != want
}

func (h *CellularHandler) usbnetReconcileBlocked() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return !h.usbnetReconcileAt.IsZero() && h.now().Before(h.usbnetReconcileAt)
}

func (h *CellularHandler) noteUsbnetReconcileFailure() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.usbnetReconcileBackoff < cellularUsbnetMinBackoff {
		h.usbnetReconcileBackoff = cellularUsbnetMinBackoff
	} else {
		h.usbnetReconcileBackoff *= 2
		if h.usbnetReconcileBackoff > cellularUsbnetMaxBackoff {
			h.usbnetReconcileBackoff = cellularUsbnetMaxBackoff
		}
	}
	h.usbnetReconcileAt = h.now().Add(h.usbnetReconcileBackoff)
	logger.Warn("cellular: usbnet reconcile backoff %s", h.usbnetReconcileBackoff)
}

func (h *CellularHandler) clearUsbnetReconcileBackoff() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.usbnetReconcileAt = time.Time{}
	h.usbnetReconcileBackoff = 0
}

// reconcileUsbnetDesired applies AT+QCFG usbnet when the live driver does not
// match cfg.Usbnet (e.g. new module ships QMI while config wants MBIM).
// Returns true if this autodial tick should skip dialing (busy / backoff /
// just applied — wait for USB renumeration).
func (h *CellularHandler) reconcileUsbnetDesired(cfg CellularConfig) bool {
	want := strings.ToLower(strings.TrimSpace(cfg.Usbnet))
	if want == "" {
		return false
	}
	if atomic.LoadInt32(&h.usbnetApplyBusy) != 0 {
		return true
	}
	live := probeUsbnetDriver()
	if !usbnetNeedsReconcile(want, live) {
		return false
	}
	if h.usbnetReconcileBlocked() {
		return true
	}

	logger.Info("cellular: usbnet desired=%s live=%s; reconciling", want, live)
	atomic.StoreInt32(&h.usbnetApplyBusy, 1)
	_ = h.stopDialer()
	err := h.applyUsbnetMode(want)
	if err != nil {
		atomic.StoreInt32(&h.usbnetApplyBusy, 0)
		logger.Warn("cellular: usbnet reconcile apply %s: %v", want, err)
		h.noteUsbnetReconcileFailure()
		return true
	}
	ok := waitUsbnetTransition(live, want, 90*time.Second)
	_ = waitForATPort(60 * time.Second)
	atomic.StoreInt32(&h.usbnetApplyBusy, 0)
	if !ok {
		logger.Warn("cellular: usbnet reconcile timeout want=%s live=%q", want, probeUsbnetDriver())
		h.noteUsbnetReconcileFailure()
		return true
	}
	h.clearUsbnetReconcileBackoff()
	clearATCache()
	h.clearDialBackoff()
	logger.Info("cellular: usbnet reconciled to %s", want)
	return true
}

func (h *CellularHandler) applyUsbnetMode(mode string) error {
	code, err := usbnetATCode(mode)
	if err != nil {
		return err
	}

	atPortMu.Lock()
	defer atPortMu.Unlock()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !anyDialerRunning(h.command) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if anyDialerRunning(h.command) {
		_ = h.stopDialer()
		time.Sleep(200 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)

	var port string
	settle := time.Now().Add(60 * time.Second)
	for {
		port = findATPort()
		if port != "" {
			break
		}
		if time.Now().After(settle) {
			if !h.hasModemControl() {
				return fmt.Errorf("no AT/QMI control device")
			}
			return fmt.Errorf("no AT port available")
		}
		time.Sleep(300 * time.Millisecond)
	}
	raw, err := atExchange(port, []string{
		fmt.Sprintf(`AT+QCFG="usbnet",%d`, code),
		"AT+CFUN=1,1",
	}, 800*time.Millisecond)
	if err != nil {
		return err
	}
	if !strings.Contains(raw, "OK") {
		return fmt.Errorf("modem rejected usbnet=%s (%s)", mode, strings.TrimSpace(raw))
	}
	clearATCache()
	logger.Info("cellular: applied usbnet=%s (AT code %d); modem resetting", mode, code)
	return nil
}
