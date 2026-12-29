'use strict';

mergeInto(LibraryManager.library, {
  $GodotCSXPlatformSave: {
    getNamespace: function () {
      var ns = (typeof globalThis !== 'undefined' && typeof globalThis.__godotcsxSaveNamespace === 'string' && globalThis.__godotcsxSaveNamespace)
        ? globalThis.__godotcsxSaveNamespace
        : 'godotcsx_default';
      return ns.replace(/[^A-Za-z0-9_.-]/g, '_');
    },
    decodeKey: function (keyPtr, keyLen) {
      if (!keyPtr || keyLen <= 0 || keyLen > 64) return null;
      var key = UTF8ToString(keyPtr, keyLen);
      return /^[A-Za-z0-9_-]{1,64}$/.test(key) ? key : null;
    },
    fullKey: function (slotKey) {
      return 'godotcsx:save:' + GodotCSXPlatformSave.getNamespace() + ':' + slotKey;
    },
    writeText: function (slotKey, text) {
      var fk = GodotCSXPlatformSave.fullKey(slotKey);
      if (typeof globalThis !== 'undefined' && globalThis.__godotcsxHostSaveStorage && typeof globalThis.__godotcsxHostSaveStorage.writeText === 'function') {
        return globalThis.__godotcsxHostSaveStorage.writeText(slotKey, fk, text) ? 1 : -3;
      }
      if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
        try {
          wx.setStorageSync(fk, text);
          return 1;
        } catch (err) {
          return -3;
        }
      }
      if (typeof globalThis !== 'undefined' && globalThis.localStorage && typeof globalThis.localStorage.setItem === 'function') {
        try {
          globalThis.localStorage.setItem(fk, text);
          return 1;
        } catch (err) {
          return -3;
        }
      }
      return -3;
    },
    encodeUtf8: function (str) {
      var out = [];
      for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        if (c < 0x80) {
          out.push(c);
        } else if (c < 0x800) {
          out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
          var next = str.charCodeAt(++i);
          var cp = 0x10000 + (((c & 0x3ff) << 10) | (next & 0x3ff));
          out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
          out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
      }
      return out;
    },
    readText: function (slotKey) {
      var fk = GodotCSXPlatformSave.fullKey(slotKey);
      if (typeof globalThis !== 'undefined' && globalThis.__godotcsxHostSaveStorage && typeof globalThis.__godotcsxHostSaveStorage.readText === 'function') {
        var hostVal = globalThis.__godotcsxHostSaveStorage.readText(slotKey, fk);
        return typeof hostVal === 'string' ? hostVal : null;
      }
      if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function') {
        try {
          var wxVal = wx.getStorageSync(fk);
          return typeof wxVal === 'string' && wxVal.length > 0 ? wxVal : null;
        } catch (err) {
          return null;
        }
      }
      if (typeof globalThis !== 'undefined' && globalThis.localStorage && typeof globalThis.localStorage.getItem === 'function') {
        try {
          var lsVal = globalThis.localStorage.getItem(fk);
          return typeof lsVal === 'string' ? lsVal : null;
        } catch (err) {
          return null;
        }
      }
      return null;
    },
    exists: function (slotKey) {
      var fk = GodotCSXPlatformSave.fullKey(slotKey);
      if (typeof globalThis !== 'undefined' && globalThis.__godotcsxHostSaveStorage && typeof globalThis.__godotcsxHostSaveStorage.exists === 'function') {
        return globalThis.__godotcsxHostSaveStorage.exists(slotKey, fk) ? 1 : 0;
      }
      if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function') {
        try {
          var wxVal = wx.getStorageSync(fk);
          return typeof wxVal === 'string' && wxVal.length > 0 ? 1 : 0;
        } catch (err) {
          return 0;
        }
      }
      if (typeof globalThis !== 'undefined' && globalThis.localStorage && typeof globalThis.localStorage.getItem === 'function') {
        try {
          return globalThis.localStorage.getItem(fk) !== null ? 1 : 0;
        } catch (err) {
          return 0;
        }
      }
      return 0;
    },
    deleteKey: function (slotKey) {
      var fk = GodotCSXPlatformSave.fullKey(slotKey);
      if (typeof globalThis !== 'undefined' && globalThis.__godotcsxHostSaveStorage && typeof globalThis.__godotcsxHostSaveStorage.deleteText === 'function') {
        return globalThis.__godotcsxHostSaveStorage.deleteText(slotKey, fk) ? 1 : -3;
      }
      if (typeof wx !== 'undefined' && typeof wx.removeStorageSync === 'function') {
        try {
          wx.removeStorageSync(fk);
          return 1;
        } catch (err) {
          return -3;
        }
      }
      if (typeof globalThis !== 'undefined' && globalThis.localStorage && typeof globalThis.localStorage.removeItem === 'function') {
        try {
          globalThis.localStorage.removeItem(fk);
          return 1;
        } catch (err) {
          return -3;
        }
      }
      return -3;
    }
  },
  godotcsx_platform_save_write__deps: ['$GodotCSXPlatformSave'],
  godotcsx_platform_save_write: function (keyPtr, keyLen, valPtr, valLen) {
    var slotKey = GodotCSXPlatformSave.decodeKey(keyPtr, keyLen);
    if (!slotKey) return -2;
    if (valLen < 0 || (valLen > 0 && !valPtr)) return -3;
    var text = valLen > 0 ? UTF8ToString(valPtr, valLen) : '';
    return GodotCSXPlatformSave.writeText(slotKey, text);
  },
  godotcsx_platform_save_read__deps: ['$GodotCSXPlatformSave'],
  godotcsx_platform_save_read: function (keyPtr, keyLen, outPtr, outCap) {
    var slotKey = GodotCSXPlatformSave.decodeKey(keyPtr, keyLen);
    if (!slotKey) return -2;
    var value = GodotCSXPlatformSave.readText(slotKey);
    if (value === null || value === undefined) return -1;
    var bytes = GodotCSXPlatformSave.encodeUtf8(value);
    var needed = bytes.length;
    if (outPtr && outCap >= needed && needed > 0) {
      HEAPU8.set(bytes, outPtr);
    }
    return needed;
  },
  godotcsx_platform_save_exists__deps: ['$GodotCSXPlatformSave'],
  godotcsx_platform_save_exists: function (keyPtr, keyLen) {
    var slotKey = GodotCSXPlatformSave.decodeKey(keyPtr, keyLen);
    if (!slotKey) return -2;
    return GodotCSXPlatformSave.exists(slotKey);
  },
  godotcsx_platform_save_delete__deps: ['$GodotCSXPlatformSave'],
  godotcsx_platform_save_delete: function (keyPtr, keyLen) {
    var slotKey = GodotCSXPlatformSave.decodeKey(keyPtr, keyLen);
    if (!slotKey) return -2;
    return GodotCSXPlatformSave.deleteKey(slotKey);
  }
});
