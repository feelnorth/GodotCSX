'use strict';

mergeInto(LibraryManager.library, {
  $GodotCSXFullHotUpdatePersist: {
    getNamespace: function () {
      var ns = (typeof globalThis !== 'undefined' && typeof globalThis.__godotcsxHotUpdateNamespace === 'string' && globalThis.__godotcsxHotUpdateNamespace)
        ? globalThis.__godotcsxHotUpdateNamespace
        : 'godotcsx_default';
      return ns.replace(/[^A-Za-z0-9_.-]/g, '_');
    },
    ensureFsDir: function (dirPath) {
      if (!dirPath) return;
      var parts = dirPath.split('/').filter(Boolean);
      var cur = '';
      for (var i = 0; i < parts.length; i++) {
        cur += '/' + parts[i];
        try {
          if (!FS.analyzePath(cur).exists) {
            FS.mkdir(cur);
          }
        } catch (err) {}
      }
    },
    bytesToBase64: function (u8) {
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      var out = [];
      var len = u8.length;
      for (var i = 0; i < len; i += 3) {
        var b0 = u8[i];
        var b1 = i + 1 < len ? u8[i + 1] : 0;
        var b2 = i + 2 < len ? u8[i + 2] : 0;
        var trip = (b0 << 16) | (b1 << 8) | b2;
        out.push(
          chars[(trip >> 18) & 63],
          chars[(trip >> 12) & 63],
          i + 1 < len ? chars[(trip >> 6) & 63] : '=',
          i + 2 < len ? chars[trip & 63] : '='
        );
      }
      return out.join('');
    },
    base64ToBytes: function (b64) {
      var table = new Int16Array(128);
      for (var i = 0; i < 128; i++) table[i] = -1;
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      for (var j = 0; j < 64; j++) table[chars.charCodeAt(j)] = j;
      var clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
      var len = clean.length;
      var pad = clean.endsWith('==') ? 2 : (clean.endsWith('=') ? 1 : 0);
      var outLen = ((len * 3) >> 2) - pad;
      var out = new Uint8Array(Math.max(0, outLen));
      var p = 0;
      for (var k = 0; k < len; k += 4) {
        var c0 = table[clean.charCodeAt(k)];
        var c1 = table[clean.charCodeAt(k + 1)];
        var c2 = k + 2 < len && clean[k + 2] !== '=' ? table[clean.charCodeAt(k + 2)] : 0;
        var c3 = k + 3 < len && clean[k + 3] !== '=' ? table[clean.charCodeAt(k + 3)] : 0;
        if (c0 < 0 || c1 < 0) break;
        var v = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (p < outLen) out[p++] = (v >> 16) & 255;
        if (p < outLen) out[p++] = (v >> 8) & 255;
        if (p < outLen) out[p++] = v & 255;
      }
      return out;
    },
    walkEmscriptenFiles: function (rootDir) {
      var results = [];
      function walk(dir, relPrefix) {
        var entries;
        try {
          entries = FS.readdir(dir);
        } catch (err) {
          return;
        }
        for (var i = 0; i < entries.length; i++) {
          var name = entries[i];
          if (name === '.' || name === '..' || name.endsWith('.tmp')) continue;
          var full = dir + '/' + name;
          var rel = relPrefix ? (relPrefix + '/' + name) : name;
          var stat;
          try {
            stat = FS.stat(full);
          } catch (err) {
            continue;
          }
          if (FS.isDir(stat.mode)) {
            walk(full, rel);
          } else if (FS.isFile(stat.mode)) {
            try {
              results.push({ rel: rel, bytes: FS.readFile(full) });
            } catch (err) {}
          }
        }
      }
      if (FS.analyzePath(rootDir).exists) {
        walk(rootDir, '');
      }
      return results;
    },
    hasWxFs: function () {
      return typeof wx !== 'undefined' && wx && typeof wx.getFileSystemManager === 'function' && wx.env && typeof wx.env.USER_DATA_PATH === 'string';
    },
    wxMkdirRecursive: function (fsMgr, dirPath) {
      var base = wx.env.USER_DATA_PATH;
      var rel = dirPath.indexOf(base) === 0 ? dirPath.slice(base.length) : dirPath;
      var parts = rel.split('/').filter(Boolean);
      var cur = base;
      for (var i = 0; i < parts.length; i++) {
        cur = cur + '/' + parts[i];
        try { fsMgr.mkdirSync(cur, true); } catch (err) {}
      }
    },
    syncInWx: function (emRoot) {
      var fsMgr = wx.getFileSystemManager();
      var wxRoot = wx.env.USER_DATA_PATH + '/godotcsx_hotupdate';
      var count = 0;
      function pullDir(wxDir, relPrefix) {
        var entries;
        try {
          entries = fsMgr.readdirSync(wxDir);
        } catch (err) {
          return;
        }
        if (!Array.isArray(entries)) return;
        for (var i = 0; i < entries.length; i++) {
          var name = entries[i];
          if (!name || name === '.' || name === '..' || name.endsWith('.tmp')) continue;
          var wxFull = wxDir + '/' + name;
          var rel = relPrefix ? (relPrefix + '/' + name) : name;
          var pulledAsFile = false;
          try {
            var data = fsMgr.readFileSync(wxFull);
            var u8 = data instanceof Uint8Array
              ? data
              : (data instanceof ArrayBuffer ? new Uint8Array(data) : new TextEncoder().encode(String(data)));
            var target = emRoot + '/' + rel;
            var parentDir = target.slice(0, target.lastIndexOf('/'));
            GodotCSXFullHotUpdatePersist.ensureFsDir(parentDir);
            FS.writeFile(target, u8);
            count++;
            pulledAsFile = true;
          } catch (err) {}
          if (!pulledAsFile) {
            pullDir(wxFull, rel);
          }
        }
      }
      GodotCSXFullHotUpdatePersist.ensureFsDir(emRoot);
      pullDir(wxRoot, '');
      return count;
    },
    syncOutWx: function (emRoot) {
      var fsMgr = wx.getFileSystemManager();
      var wxRoot = wx.env.USER_DATA_PATH + '/godotcsx_hotupdate';
      GodotCSXFullHotUpdatePersist.wxMkdirRecursive(fsMgr, wxRoot);
      var files = GodotCSXFullHotUpdatePersist.walkEmscriptenFiles(emRoot);
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        var wxTarget = wxRoot + '/' + f.rel;
        var parentDir = wxTarget.slice(0, wxTarget.lastIndexOf('/'));
        GodotCSXFullHotUpdatePersist.wxMkdirRecursive(fsMgr, parentDir);
        var buf = f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength);
        try {
          fsMgr.writeFileSync(wxTarget, buf);
        } catch (err) {}
      }
      return files.length;
    },
    syncInLocalStorage: function (emRoot) {
      if (typeof globalThis === 'undefined' || !globalThis.localStorage) return 0;
      var ns = GodotCSXFullHotUpdatePersist.getNamespace();
      var idxKey = 'godotcsx:hotupdate:' + ns + ':index';
      var rawIdx;
      try {
        rawIdx = globalThis.localStorage.getItem(idxKey);
      } catch (err) {
        return 0;
      }
      if (!rawIdx) return 0;
      var list;
      try {
        list = JSON.parse(rawIdx);
      } catch (err) {
        return 0;
      }
      if (!Array.isArray(list)) return 0;
      GodotCSXFullHotUpdatePersist.ensureFsDir(emRoot);
      var count = 0;
      for (var i = 0; i < list.length; i++) {
        var rel = String(list[i] || '');
        if (!rel || rel.indexOf('..') >= 0) continue;
        try {
          var b64 = globalThis.localStorage.getItem('godotcsx:hotupdate:' + ns + ':file:' + rel);
          if (typeof b64 !== 'string') continue;
          var bytes = GodotCSXFullHotUpdatePersist.base64ToBytes(b64);
          var target = emRoot + '/' + rel;
          var parentDir = target.slice(0, target.lastIndexOf('/'));
          GodotCSXFullHotUpdatePersist.ensureFsDir(parentDir);
          FS.writeFile(target, bytes);
          count++;
        } catch (err) {}
      }
      return count;
    },
    syncOutLocalStorage: function (emRoot) {
      if (typeof globalThis === 'undefined' || !globalThis.localStorage) return 0;
      var ns = GodotCSXFullHotUpdatePersist.getNamespace();
      var idxKey = 'godotcsx:hotupdate:' + ns + ':index';
      var files = GodotCSXFullHotUpdatePersist.walkEmscriptenFiles(emRoot);
      var newRelList = [];
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        newRelList.push(f.rel);
        try {
          globalThis.localStorage.setItem(
            'godotcsx:hotupdate:' + ns + ':file:' + f.rel,
            GodotCSXFullHotUpdatePersist.bytesToBase64(f.bytes)
          );
        } catch (err) {}
      }
      try {
        globalThis.localStorage.setItem(idxKey, JSON.stringify(newRelList));
      } catch (err) {}
      return files.length;
    }
  },
  godotcsx_full_hotupdate_sync_in__deps: ['$GodotCSXFullHotUpdatePersist', '$UTF8ToString'],
  godotcsx_full_hotupdate_sync_in: function (rootPtr, rootLen) {
    if (!rootPtr || rootLen <= 0) return 0;
    var emRoot = UTF8ToString(rootPtr, rootLen).replace(/\/+$/, '');
    if (GodotCSXFullHotUpdatePersist.hasWxFs()) {
      return GodotCSXFullHotUpdatePersist.syncInWx(emRoot);
    }
    return GodotCSXFullHotUpdatePersist.syncInLocalStorage(emRoot);
  },
  godotcsx_full_hotupdate_sync_out__deps: ['$GodotCSXFullHotUpdatePersist', '$UTF8ToString'],
  godotcsx_full_hotupdate_sync_out: function (rootPtr, rootLen) {
    if (!rootPtr || rootLen <= 0) return 0;
    var emRoot = UTF8ToString(rootPtr, rootLen).replace(/\/+$/, '');
    if (GodotCSXFullHotUpdatePersist.hasWxFs()) {
      return GodotCSXFullHotUpdatePersist.syncOutWx(emRoot);
    }
    return GodotCSXFullHotUpdatePersist.syncOutLocalStorage(emRoot);
  }
});
