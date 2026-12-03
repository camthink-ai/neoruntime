import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { getItem, setItem, removeItem, clear, hasItem } from '@/utils/storage';

describe('Storage Utils', () => {
  let mockGetItem: ReturnType<typeof vi.fn>;
  let mockSetItem: ReturnType<typeof vi.fn>;
  let mockRemoveItem: ReturnType<typeof vi.fn>;
  let mockClear: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const values = new Map<string, string>();
    mockGetItem = vi.fn((key: string) => values.get(key) ?? null);
    mockSetItem = vi.fn((key: string, value: string) => {
      values.set(key, String(value));
    });
    mockRemoveItem = vi.fn((key: string) => {
      values.delete(key);
    });
    mockClear = vi.fn(() => values.clear());

    // Use vi.stubGlobal instead of Object.defineProperty, safer
    vi.stubGlobal('localStorage', {
      getItem: mockGetItem,
      setItem: mockSetItem,
      removeItem: mockRemoveItem,
      clear: mockClear,
      length: 0,
      key: vi.fn(),
    });

    // Clear all mock calls
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Use vi.unstubAllGlobals to safely clean up all global stubs
    vi.unstubAllGlobals();
  });

  describe('getItem', () => {
    it('should successfully get string value', () => {
      // Implementation uses JSON.parse, so return valid JSON string here
      mockGetItem.mockReturnValue('"test-value"');

      const result = getItem('test-key');
      expect(result).toBe('test-value');
      expect(mockGetItem).toHaveBeenCalledWith('test-key');
    });

    it('should successfully get object value', () => {
      const mockValue = '{"name":"test","age":25}';
      mockGetItem.mockReturnValue(mockValue);

      const result = getItem<{ name: string; age: number }>('test-key');
      expect(result).toEqual({ name: 'test', age: 25 });
    });

    it('should return null when key does not exist', () => {
      mockGetItem.mockReturnValue(null);

      const result = getItem('non-existent-key');
      expect(result).toBeNull();
    });

    it.each(['dark', 'en', 'invalid-json'])(
      'should preserve the raw localStorage string %s',
      value => {
        // store.js accepts values written without JSON serialization, as
        // next-themes does for the shared theme key.
        window.localStorage.setItem('test-key', value);

        expect(getItem('test-key')).toBe(value);
        expect(mockGetItem).toHaveBeenCalledWith('test-key');
      }
    );

    it('should return null when localStorage is unavailable', () => {
      // Mock localStorage unavailable
      Object.defineProperty(window, 'localStorage', {
        value: undefined,
        writable: true,
      });

      const result = getItem('test-key');
      expect(result).toBeNull();
    });
  });

  describe('setItem', () => {
    it('should successfully set string value', () => {
      const key = 'test-key';
      const value = 'test-value';

      setItem(key, value);

      expect(mockSetItem).toHaveBeenCalledWith(key, JSON.stringify(value));
    });

    it('should successfully set object value', () => {
      const key = 'test-key';
      const value = { name: 'test', age: 25 };

      setItem(key, value);

      expect(mockSetItem).toHaveBeenCalledWith(key, JSON.stringify(value));
    });

    it('should successfully set number value', () => {
      const key = 'test-key';
      const value = 42;

      setItem(key, value);

      expect(mockSetItem).toHaveBeenCalledWith(key, JSON.stringify(value));
    });

    it('should successfully set array value', () => {
      const key = 'test-key';
      const value = [1, 2, 3, 'test'];

      setItem(key, value);

      expect(mockSetItem).toHaveBeenCalledWith(key, JSON.stringify(value));
    });

    it('should handle localStorage unavailable case', () => {
      // Mock localStorage unavailable
      Object.defineProperty(window, 'localStorage', {
        value: undefined,
        writable: true,
      });

      // Should not throw error
      expect(() => setItem('test-key', 'test-value')).not.toThrow();
    });

    it('should handle localStorage storage failure case', () => {
      // Mock setItem throwing error
      mockSetItem.mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });

      // Should not throw error
      expect(() => setItem('test-key', 'test-value')).not.toThrow();
    });
  });

  describe('removeItem', () => {
    it('should successfully remove specified item', () => {
      const key = 'test-key';

      removeItem(key);

      expect(mockRemoveItem).toHaveBeenCalledWith(key);
    });

    it('should handle localStorage unavailable case', () => {
      // Mock localStorage unavailable
      Object.defineProperty(window, 'localStorage', {
        value: undefined,
        writable: true,
      });

      // Should not throw error
      expect(() => removeItem('test-key')).not.toThrow();
    });

    it('should handle removeItem failure case', () => {
      // Mock removeItem throwing error
      mockRemoveItem.mockImplementation(() => {
        throw new Error('Access denied');
      });

      // Should not throw error
      expect(() => removeItem('test-key')).not.toThrow();
    });
  });

  describe('clear', () => {
    it('should successfully clear all items', () => {
      clear();

      expect(mockClear).toHaveBeenCalled();
    });

    it('should handle localStorage unavailable case', () => {
      // Mock localStorage unavailable
      Object.defineProperty(window, 'localStorage', {
        value: undefined,
        writable: true,
      });

      // Should not throw error
      expect(() => clear()).not.toThrow();
    });

    it('should handle clear failure case', () => {
      // Mock clear throwing error
      mockClear.mockImplementation(() => {
        throw new Error('Access denied');
      });

      // Should not throw error
      expect(() => clear()).not.toThrow();
    });
  });

  describe('hasItem', () => {
    it('should return true when item exists', () => {
      // Mock getItem returning valid JSON string
      mockGetItem.mockReturnValue('"test-value"');

      const result = hasItem('test-key');
      expect(result).toBe(true);
    });

    it('should return false when item does not exist', () => {
      // Mock getItem returning null
      mockGetItem.mockReturnValue(null);

      const result = hasItem('test-key');
      expect(result).toBe(false);
    });

    it('should report a raw string as present until the key is removed', () => {
      window.localStorage.setItem('test-key', 'dark');

      expect(hasItem('test-key')).toBe(true);

      removeItem('test-key');

      expect(hasItem('test-key')).toBe(false);
    });

    it('should return false when localStorage is unavailable', () => {
      // Mock localStorage unavailable
      Object.defineProperty(window, 'localStorage', {
        value: undefined,
        writable: true,
      });

      const result = hasItem('test-key');
      expect(result).toBe(false);
    });
  });

  describe('Edge cases', () => {
    it('should handle empty string key', () => {
      setItem('', 'test-value');
      expect(mockSetItem).toHaveBeenCalledWith(
        '',
        JSON.stringify('test-value')
      );

      // Mock getItem returning set JSON value
      mockGetItem.mockReturnValue('"test-value"');
      const result = getItem('');
      expect(result).toBe('test-value');
    });

    it('should store a null value as JSON null', () => {
      setItem('null-key', null);
      expect(mockSetItem).toHaveBeenCalledWith('null-key', 'null');
      expect(getItem('null-key')).toBeNull();
    });

    it('should remove an existing value when set to undefined', () => {
      setItem('undefined-key', 'previous-value');
      expect(getItem('undefined-key')).toBe('previous-value');
      expect(hasItem('undefined-key')).toBe(true);
      mockSetItem.mockClear();

      setItem('undefined-key', undefined);

      expect(mockRemoveItem).toHaveBeenCalledWith('undefined-key');
      expect(mockSetItem).not.toHaveBeenCalled();
      expect(getItem('undefined-key')).toBeNull();
      expect(hasItem('undefined-key')).toBe(false);
    });

    it('should handle special character keys', () => {
      const specialKey = 'test-key-with-special-chars!@#$%^&*()';
      const value = 'test-value';

      setItem(specialKey, value);
      expect(mockSetItem).toHaveBeenCalledWith(
        specialKey,
        JSON.stringify(value)
      );
    });

    it('should handle large objects', () => {
      const largeObject = {
        id: 1,
        name: 'Test Object',
        data: Array.from({ length: 1000 }, (_, i) => `item-${i}`),
        metadata: {
          created: new Date().toISOString(),
          tags: ['test', 'large', 'object'],
        },
      };

      setItem('large-object', largeObject);
      expect(mockSetItem).toHaveBeenCalledWith(
        'large-object',
        JSON.stringify(largeObject)
      );
    });
  });

  describe('Error handling', () => {
    it('should handle completely unavailable localStorage case', () => {
      // Safely remove localStorage
      try {
        delete (window as any).localStorage;
      } catch {
        // If cannot delete, set to undefined
        (window as any).localStorage = undefined;
      }

      expect(() => getItem('test-key')).not.toThrow();
      expect(() => setItem('test-key', 'value')).not.toThrow();
      expect(() => removeItem('test-key')).not.toThrow();
      expect(() => clear()).not.toThrow();
      expect(() => hasItem('test-key')).not.toThrow();
    });

    it('should handle localStorage methods not existing case', () => {
      // Mock localStorage exists but methods don't exist
      const brokenLocalStorage = {} as Storage;
      Object.defineProperty(window, 'localStorage', {
        value: brokenLocalStorage,
        writable: true,
      });

      expect(() => getItem('test-key')).not.toThrow();
      expect(() => setItem('test-key', 'value')).not.toThrow();
      expect(() => removeItem('test-key')).not.toThrow();
      expect(() => clear()).not.toThrow();
      expect(() => hasItem('test-key')).not.toThrow();
    });
  });
});
