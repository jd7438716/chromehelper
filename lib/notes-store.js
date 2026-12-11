/* lib/notes-store.js — 笔记库存储层（IndexedDB 封装 + 可注入适配器）
 * 分工：
 *   idbAdapter(factory)  只做 Promise 化（request / oncomplete），不重复校验
 *   createStore(adapter) 唯一校验点（id 非空、正文 UTF-8 上限、list 排序），委托 adapter
 * 默认实例 = createStore(idbAdapter(() => g.indexedDB))，导出 put/get/list/remove/clear 供宿主与 UI 直接调用。
 * std: STD-103 | W3C Indexed Database API 3.0 | 对象仓库 keyPath='id'；事务 oncomplete 才算成功；put 为 upsert
 * std: STD-104 | Chrome Extensions Manifest V3 平台约定（side panel / 扩展页）| 侧栏同源页直接用 IndexedDB；不新增权限
 * std: STD-111 | 项目既有约定 — 分层与测试口径 | IIFE 挂 g.NOTES_STORE + 可选 module.exports；不引用 chrome.*
 */
(function (g) {
  const DB_NAME = 'dsh-notes';
  const STORE_NAME = 'notes';
  const VERSION = 1;
  // 单条正文上限：与 save_note 的 5 MB 同口径（按 UTF-8 字节，不是字符数）
  const MAX_CONTENT_BYTES = 5 * 1024 * 1024;

  /** UTF-8 字节数（与 lib/host-chrome.js#utf8Bytes 同算法；存储层不跨文件依赖宿主） */
  function utf8Bytes(str) {
    const s = String(str == null ? '' : str);
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; } else n += 3;
      } else n += 3;
    }
    return n;
  }

  /**
   * 真 IndexedDB 适配器。factory 返回 indexedDB（测试可传 () => undefined 验降级）。
   * - 懒 open：第一次调用才打开；open 缓存一个 Promise，失败置空允许下次重试
   * - onupgradeneeded 建仓（keyPath 'id'）
   * - 写/读都以事务 oncomplete 为成功边界（避免「界面显示已入库但事务回滚」）
   * std: STD-103 | W3C Indexed Database API 3.0 | onupgradeneeded 建仓；request 结果 + tx.oncomplete 双段等待
   */
  function idbAdapter(factory) {
    const getFactory = typeof factory === 'function' ? factory : () => g.indexedDB;
    let openPromise = null;

    function openDb() {
      if (openPromise) return openPromise;
      openPromise = new Promise((resolve, reject) => {
        let f = null;
        try { f = getFactory(); } catch (e) { reject(e); return; }
        if (!f || typeof f.open !== 'function') {
          reject(new Error('当前环境不支持 IndexedDB（笔记库不可用）'));
          return;
        }
        let req;
        try {
          req = f.open(DB_NAME, VERSION);
        } catch (e) {
          reject(e);
          return;
        }
        req.onupgradeneeded = () => {
          const db = req.result;
          if (db && db.objectStoreNames && !db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          // 另一个页面要求升级时先关旧连接，避免长期 blocked
          db.onversionchange = () => { try { db.close(); } catch (_) { /* 已关闭 */ } };
          resolve(db);
        };
        req.onerror = () => reject(req.error || new Error('打开笔记库失败'));
        req.onblocked = () => reject(new Error('笔记库被其它页面占用，暂时打不开（关掉其它侧栏后重试）'));
      });
      // 失败不缓存：下次调用重新尝试（例如另一个标签页刚关掉）
      openPromise.catch(() => { openPromise = null; });
      return openPromise;
    }

    /**
     * 单事务执行：run(objectStore) 返回一个 IDBRequest。
     * 结果在 request.onsuccess 记录，事务 oncomplete 才 resolve（写入成功边界）。
     */
    function withStore(mode, run) {
      return openDb().then((db) => new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(STORE_NAME, mode);
        } catch (e) {
          reject(e);
          return;
        }
        let result;
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error || new Error('笔记库事务失败'));
        tx.onabort = () => reject(tx.error || new Error('笔记库事务被中止（可能是存储配额不足）'));
        let req;
        try {
          req = run(tx.objectStore(STORE_NAME));
        } catch (e) {
          reject(e);
          return;
        }
        if (req) req.onsuccess = () => { result = req.result; };
      }));
    }

    return {
      put: (entry) => withStore('readwrite', (s) => s.put(entry)).then(() => undefined),
      get: (id) => withStore('readonly', (s) => s.get(String(id))).then((r) => (r == null ? null : r)),
      list: () => withStore('readonly', (s) => s.getAll()).then((r) => (Array.isArray(r) ? r : [])),
      remove: (id) => withStore('readwrite', (s) => s.delete(String(id))).then(() => undefined),
      clear: () => withStore('readwrite', (s) => s.clear()).then(() => undefined),
    };
  }

  /**
   * 包装任意适配器：唯一校验点 + list 排序（createdAt 降序）。
   * - id 必须是非空字符串（主键，空 id 会让 put 静默失败）
   * - content 为字符串且 UTF-8 > 5MB → 抛 NOTES_TOO_LARGE（带 code，宿主据此降级为「只存元信息」）
   * std: STD-106 | OWASP ASVS 4.0.3 — V5 输入校验 | id 非空；正文按 UTF-8 字节限 5MB；错误中文可归因
   */
  function createStore(adapter) {
    const a = adapter || {};
    const call = (name, ...args) => {
      if (typeof a[name] !== 'function') {
        return Promise.reject(new Error(`笔记库适配器缺少 ${name}()（笔记库不可用）`));
      }
      return Promise.resolve(a[name](...args));
    };

    async function put(entry) {
      const e = entry && typeof entry === 'object' ? entry : {};
      const id = String(e.id == null ? '' : e.id).trim();
      if (!id) throw new Error('笔记缺少 id：无法入库（id 必须是非空字符串）。');
      if (typeof e.content === 'string') {
        const bytes = utf8Bytes(e.content);
        if (bytes > MAX_CONTENT_BYTES) {
          const err = new Error(`笔记内容过大：${bytes} 字节（单条上限 5 MB）`);
          err.code = 'NOTES_TOO_LARGE';
          err.bytes = bytes;
          throw err;
        }
      }
      await call('put', Object.assign({}, e, { id }));
      return true;
    }

    async function get(id) {
      const row = await call('get', String(id == null ? '' : id).trim());
      return row == null ? null : row;
    }

    async function list() {
      const rows = await call('list');
      const arr = Array.isArray(rows) ? rows.slice() : [];
      // createdAt 降序（新在前）；缺字段按 0，非数值不参与比较
      arr.sort((x, y) => {
        const bx = Number(x && x.createdAt);
        const by = Number(y && y.createdAt);
        return (Number.isFinite(by) ? by : 0) - (Number.isFinite(bx) ? bx : 0);
      });
      return arr;
    }

    async function remove(id) {
      await call('remove', String(id == null ? '' : id).trim());
      return true;
    }

    async function clear() {
      await call('clear');
      return true;
    }

    return { put, get, list, remove, clear };
  }

  const defaultStore = createStore(idbAdapter(() => g.indexedDB));

  const API = {
    createStore,
    idbAdapter,
    DB_NAME,
    STORE_NAME,
    VERSION,
    MAX_CONTENT_BYTES,
    put: (entry) => defaultStore.put(entry),
    get: (id) => defaultStore.get(id),
    list: () => defaultStore.list(),
    remove: (id) => defaultStore.remove(id),
    clear: () => defaultStore.clear(),
  };
  g.NOTES_STORE = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);
