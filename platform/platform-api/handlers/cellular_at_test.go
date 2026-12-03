package handlers

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestWaitForATPortSerializesProbe(t *testing.T) {
	setCellularProbePrefs(nil)
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 100; i++ {
			atPortMu.Lock()
			lastATPort = ""
			atPortMu.Unlock()
		}
	}()
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 100; i++ {
			waitForATPort(0 * time.Second)
		}
	}()
	close(start)
	wg.Wait()
}

func TestCellularProbePrefsSnapshotIsolation(t *testing.T) {
	t.Cleanup(func() { setCellularProbePrefs(nil) })
	hw := &CellularHWProfile{
		AT:      CellularAT{Ports: []string{"/dev/test-at"}, PortGlob: "/dev/test-*"},
		Control: CellularControl{Globs: []string{"/dev/test-control"}},
		Net:     CellularNet{Ifaces: []string{"test-net"}},
		Paths:   CellularPaths{SysfsNet: "/test/net"},
		Dialer:  CellularDialer{Binaries: []string{"test-dialer"}},
	}
	setCellularProbePrefs(hw)
	hw.AT.Ports[0] = "changed"
	hw.Control.Globs[0] = "changed"
	hw.Net.Ifaces[0] = "changed"
	hw.Dialer.Binaries[0] = "changed"
	first := getCellularProbePrefs()
	if first.preferredATPorts[0] != "/dev/test-at" || first.controlGlobs[0] != "/dev/test-control" || first.netIfaces[0] != "test-net" || first.dialerNames[0] != "test-dialer" {
		t.Fatalf("profile mutation changed published preferences: %+v", first)
	}
	first.preferredATPorts[0] = "changed"
	first.controlGlobs[0] = "changed"
	first.netIfaces[0] = "changed"
	first.dialerNames[0] = "changed"
	second := getCellularProbePrefs()
	if second.preferredATPorts[0] != "/dev/test-at" || second.controlGlobs[0] != "/dev/test-control" || second.netIfaces[0] != "test-net" || second.dialerNames[0] != "test-dialer" {
		t.Fatalf("snapshot mutation changed shared preferences: %+v", second)
	}
}

func TestCellularProbePrefsConcurrentReplacement(t *testing.T) {
	t.Cleanup(func() { setCellularProbePrefs(nil) })
	profile := func(name string) *CellularHWProfile {
		return &CellularHWProfile{
			AT:      CellularAT{Ports: []string{name}, PortGlob: name},
			Control: CellularControl{Globs: []string{name}},
			Net:     CellularNet{Ifaces: []string{name}},
			Paths:   CellularPaths{SysfsNet: name},
			Dialer:  CellularDialer{Binaries: []string{name}},
		}
	}
	first, second := profile("first"), profile("second")
	setCellularProbePrefs(first)
	start := make(chan struct{})
	errs := make(chan error, 1)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 1000; i++ {
			setCellularProbePrefs(second)
			setCellularProbePrefs(first)
		}
	}()
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 1000; i++ {
			prefs := getCellularProbePrefs()
			if prefs.atPortGlob != prefs.preferredATPorts[0] || prefs.controlGlobs[0] != prefs.atPortGlob || prefs.netIfaces[0] != prefs.atPortGlob || prefs.sysfsNet != prefs.atPortGlob || prefs.dialerNames[0] != prefs.atPortGlob {
				errs <- fmt.Errorf("mixed preferences from concurrent profiles: %+v", prefs)
				return
			}
		}
	}()
	close(start)
	wg.Wait()
	select {
	case err := <-errs:
		t.Fatal(err)
	default:
	}
}

func TestUsbnetNeedsReconcile(t *testing.T) {
	cases := []struct {
		want, live string
		need       bool
	}{
		{"mbim", "qmi", true},
		{"mbim", "mbim", false},
		{"qmi", "mbim", true},
		{"ecm", "ecm", false},
		{"ecm", "qmi", true},
		{"mbim", "", false}, // empty live = iface not up yet
		{"", "qmi", false},
		{"MBIM", "QMI", true},
		{" mbim ", " mbim ", false},
	}
	for _, tc := range cases {
		got := usbnetNeedsReconcile(tc.want, tc.live)
		if got != tc.need {
			t.Fatalf("want=%q live=%q got=%v wantNeed=%v", tc.want, tc.live, got, tc.need)
		}
	}
}

func TestParseModemIdentityEM05(t *testing.T) {
	raw := "" +
		"ATI\nQuectel\nEM05-G\nRevision: EM05GFAR07A07M1G\n\nOK\n" +
		"AT+CPIN?\n+CPIN: READY\n\nOK\n" +
		"AT+CGSN\n869283051036293\n\nOK\n" +
		"AT+CIMI\n460115211256250\n\nOK\n" +
		"AT+CCID\n+CCID: 89860324245920230936\n\nOK\n" +
		"AT+COPS?\n+COPS: 0,0,\"CHN-CT\",7\n\nOK\n" +
		"AT+CEREG?\n+CEREG: 0,1\n\nOK\n" +
		"AT+QCSQ\n+QCSQ: \"LTE\",67,-97,166,-11\n\nOK\n" +
		"AT+CNUM\n+CNUM: ,\"+8617706006579\",145\n\nOK\n"

	id := parseModemIdentity(raw)
	if !id.OK || !id.SIMReady {
		t.Fatalf("ready: %+v", id)
	}
	if id.IMEI != "869283051036293" {
		t.Fatalf("imei=%q", id.IMEI)
	}
	if id.IMSI != "460115211256250" {
		t.Fatalf("imsi=%q", id.IMSI)
	}
	if id.ICCID != "89860324245920230936" {
		t.Fatalf("iccid=%q", id.ICCID)
	}
	if id.Operator != "CHN-CT" {
		t.Fatalf("operator=%q", id.Operator)
	}
	if id.Network != "LTE" {
		t.Fatalf("network=%q", id.Network)
	}
	if id.MSISDN != "+8617706006579" {
		t.Fatalf("msisdn=%q", id.MSISDN)
	}
	if id.Firmware != "EM05GFAR07A07M1G" {
		t.Fatalf("fw=%q", id.Firmware)
	}
	if id.RegState != "registered" {
		t.Fatalf("reg=%q", id.RegState)
	}
	if id.SignalRSRP == nil || *id.SignalRSRP != -97 {
		t.Fatalf("rsrp=%v", id.SignalRSRP)
	}
	if id.SignalRSRQ == nil || *id.SignalRSRQ != -11 {
		t.Fatalf("rsrq=%v", id.SignalRSRQ)
	}
}

func TestCeregState(t *testing.T) {
	if ceregState("5") != "roaming" {
		t.Fatal(ceregState("5"))
	}
}

func TestNormalizeICCID(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"89860324245920230936", "89860324245920230936"},
		{"898600F51314F2176473", "898600513142176473"},
		{"898600f51314f2176473", "898600513142176473"},
		{" 898600F51314F2176473 ", "898600513142176473"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := normalizeICCID(tc.in); got != tc.want {
			t.Fatalf("normalizeICCID(%q)=%q want %q", tc.in, got, tc.want)
		}
	}
}

func TestParseModemIdentityMobileICCIDWithFPadding(t *testing.T) {
	raw := "" +
		"AT+CPIN?\n+CPIN: READY\n\nOK\n" +
		"AT+CGSN\n869283050961210\n\nOK\n" +
		"AT+CIMI\n460026592329973\n\nOK\n" +
		"AT+CCID\n+CCID: 898600F51314F2176473\n\nOK\n" +
		"AT+COPS?\n+COPS: 0,0,\"CHINA MOBILE\",7\n\nOK\n"
	id := parseModemIdentity(raw)
	if id.ICCID != "898600513142176473" {
		t.Fatalf("iccid=%q", id.ICCID)
	}
	if id.IMSI != "460026592329973" {
		t.Fatalf("imsi=%q", id.IMSI)
	}
	if id.Operator != "CHINA MOBILE" {
		t.Fatalf("operator=%q", id.Operator)
	}
}

func TestParseModemIdentityQCCIDWithFPadding(t *testing.T) {
	raw := "AT+QCCID\n+QCCID: 898600F51314F2176473\n\nOK\n"
	id := parseModemIdentity(raw)
	if id.ICCID != "898600513142176473" {
		t.Fatalf("iccid=%q", id.ICCID)
	}
}

func TestParseModemIdentityIMSINotIMEI(t *testing.T) {
	// When CIMI fails, IMSI must stay empty — not reuse CGSN/IMEI digits.
	raw := "" +
		"AT+CPIN?\n+CPIN: READY\n\nOK\n" +
		"AT+CGSN\n869283051036293\n\nOK\n" +
		"AT+CIMI\nERROR\n" +
		"AT+CCID\n+CCID: 89860324245920230936\n\nOK\n"
	id := parseModemIdentity(raw)
	if id.IMEI != "869283051036293" {
		t.Fatalf("imei=%q", id.IMEI)
	}
	if id.IMSI != "" {
		t.Fatalf("imsi should be empty, got %q", id.IMSI)
	}
}

func TestParseModemIdentityPrefixedCGSNCIMI(t *testing.T) {
	raw := "" +
		"AT+CPIN?\n+CPIN: READY\n\nOK\n" +
		"AT+CGSN\n+CGSN: 869283051036293\n\nOK\n" +
		"AT+CIMI\n+CIMI: 460115211256250\n\nOK\n" +
		"AT+CCID\n+CCID: 89860324245920230936\n\nOK\n"
	id := parseModemIdentity(raw)
	if id.IMEI != "869283051036293" {
		t.Fatalf("imei=%q", id.IMEI)
	}
	if id.IMSI != "460115211256250" {
		t.Fatalf("imsi=%q", id.IMSI)
	}
}

func TestParseModemIdentitySIMAbsentCME10(t *testing.T) {
	raw := "" +
		"AT+CPIN?\n+CME ERROR: 10\n" +
		"AT+CGSN\n869283051036293\n\nOK\n" +
		"AT+CIMI\nERROR\n" +
		"AT+CCID\n+CME ERROR: 13\n"
	id := parseModemIdentity(raw)
	if id.SIMReady {
		t.Fatalf("SIM should not be ready: %+v", id)
	}
	if id.IMEI != "869283051036293" {
		t.Fatalf("imei=%q", id.IMEI)
	}
	if id.IMSI != "" || id.ICCID != "" {
		t.Fatalf("SIM fields should be empty: imsi=%q iccid=%q", id.IMSI, id.ICCID)
	}
}

func TestParseModemIdentityEchoedCGSN(t *testing.T) {
	// atExchange injects the command name, then the modem may also echo it
	// when ATE0 has not taken effect yet — digits must still be found.
	raw := "" +
		"AT+CPIN?\n+CPIN: READY\n\nOK\n" +
		"AT+CGSN\nAT+CGSN\r\n869283051036293\r\n\r\nOK\r\n\n" +
		"AT+CIMI\nAT+CIMI\r\n460115211256250\r\n\r\nOK\r\n\n" +
		"AT+CCID\n+CCID: 89860324245920230936\n\nOK\n"
	id := parseModemIdentity(raw)
	if id.IMEI != "869283051036293" {
		t.Fatalf("imei=%q", id.IMEI)
	}
	if id.IMSI != "460115211256250" {
		t.Fatalf("imsi=%q", id.IMSI)
	}
}

func TestParseCPINResponse(t *testing.T) {
	ready, ok := parseCPINResponse("AT+CPIN?\n+CPIN: READY\n\nOK\n")
	if !ok || !ready {
		t.Fatalf("ready want true,true got %v,%v", ready, ok)
	}
	ready, ok = parseCPINResponse("AT+CPIN?\n+CPIN: SIM PIN\n\nOK\n")
	if !ok || ready {
		t.Fatalf("pin want false,true got %v,%v", ready, ok)
	}
	ready, ok = parseCPINResponse("AT+CPIN?\n+CME ERROR: 13\n")
	if !ok || ready {
		t.Fatalf("cme13 want false,true got %v,%v", ready, ok)
	}
	ready, ok = parseCPINResponse("AT+CPIN?\n+CME ERROR: 10\n")
	if !ok || ready {
		t.Fatalf("cme10 want false,true got %v,%v", ready, ok)
	}
	_, ok = parseCPINResponse("")
	if ok {
		t.Fatal("empty should not be ok")
	}
}
