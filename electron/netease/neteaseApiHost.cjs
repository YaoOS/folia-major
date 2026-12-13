const path = require('path');
const { Worker, SHARE_ENV } = require('worker_threads');

// electron/netease/neteaseApiHost.cjs
// 主进程这一侧。网易云本地 API 在工作线程里加载和运行（neteaseApiWorker.cjs，原因写在那里）；
// 这里开线程，把「启动」和「取诊断」发过去等回话，把线程里的日志接回主进程的 console。

// 创建主进程用来指挥网易云 API 工作线程的对象。线程在第一次用到（preload 或 start）时才开。
// 线程结束时（不管怎么结束的）这里记一行日志，再调 onExit(code, error)；error 就是等着的请求被拒绝时拿到的那一个。
function createNeteaseApiHost({
  // env: SHARE_ENV 让线程读写进程自己的环境变量，和这个包在主线程里运行时一样。不写的话线程拿到的是
  // 一份拷贝：Windows 上那份拷贝认大小写（存成 Temp 的读不成 TEMP），主进程后来改的它也看不到。
  createWorker = () => new Worker(path.join(__dirname, 'neteaseApiWorker.cjs'), { env: SHARE_ENV }),
  logger = console,
  onUnhandledRejection = () => {},
  onWorkerError = (error) => { throw error; },
  onExit = () => {},
  // 内置音源的开关存在主进程的设置里（线程里没有 electron-store）：开线程时把当前值发过去，
  // 之后每次切换再由 setAudioUnblockEnabled 同步。
  readAudioUnblockEnabled = () => true,
  writeAudioUnblockEnabled = () => {},
  // 线程里换出来的第三方地址要登记到主进程的请求过滤白名单（CORS），逐条通知过来。
  onAudioUnblockAudioUrl = () => {},
} = {}) {
  let worker = null;
  let nextRequestId = 1;
  const pending = new Map();

  const handleMessage = (message) => {
    if (message.type === 'log') {
      // 写的那一刻再取方法：主进程的 console 是被接管过的，早先存下的引用会绕过去。
      (logger[message.level] || logger.log).apply(logger, message.args);
    } else if (message.type === 'unhandled-rejection') {
      onUnhandledRejection(message.reason);
    } else if (message.type === 'netease-unblock-audio-url') {
      // 线程里换出来的地址：登记进主进程的白名单，否则媒体请求会栽在缺 CORS 头上。
      if (typeof message.url === 'string' && message.url) onAudioUnblockAudioUrl(message.url);
    } else if (message.type === 'result') {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.ok) {
        request?.resolve(message.value);
      } else if (message.offline && message.error && typeof message.error === 'object') {
        // 断网造成的失败：标记放回错上，主进程按它把状态记成断网（markApiDown）。
        request?.reject(Object.assign(message.error, { offline: true }));
      } else {
        request?.reject(message.error);
      }
    }
  };

  const ensureWorker = () => {
    if (worker) {
      return worker;
    }

    const created = createWorker();
    worker = created;
    created.on('message', handleMessage);
    // 内置音源的开关存在主进程，线程只需要镜像它：开线程时先同步一次（不等回话，线程在加载包）。
    try {
      created.postMessage({ type: 'audio-unblock-config', enabled: readAudioUnblockEnabled() });
    } catch {
      // 线程刚建就没了：下一次 ensureWorker 会重开并再同步一次。
    }
    // 线程里未捕获的异常。默认的处理是原样抛出：它和主线程里的异常走同一条路（写崩溃报告、退出）。
    created.on('error', onWorkerError);
    created.on('exit', (code) => {
      if (worker === created) {
        worker = null;
      }
      // 线程没了，等着的回话不会再来；下一次启动会开一个新的线程。
      const error = new Error(`Netease API worker exited with code ${code}`);
      logger.error(`[Netease API] worker thread exited with code ${code}`);
      pending.forEach(({ reject }) => reject(error));
      pending.clear();
      onExit(code, error);
    });
    return created;
  };

  const request = (type, payload = {}) => new Promise((resolve, reject) => {
    const id = nextRequestId;
    nextRequestId += 1;
    pending.set(id, { resolve, reject });
    ensureWorker().postMessage({ ...payload, type, id });
  });

  return {
    // 提前把线程开出来，让它先加载包。
    preload: () => {
      ensureWorker();
    },
    // 在线程里拉起 API（端口由线程挑），监听成功后 resolve { port }；失败时 reject 的是线程里抛出的那个值。
    start: ({ host }) => request('start', { host }),
    // 拉起步骤、登录请求、扫码身份、内置音源状态与上游连接都记在线程里（请求在那里发出）。线程还没开过时，
    // 给同样形状的空记录（内置音源给 null：没线程就没有它的计数）。
    diagnostics: () => (
      worker
        ? request('diagnostics')
        : Promise.resolve({ startup: [], login: null, identity: null, audioUnblock: null, connections: [] })
    ),
    /** 内置音源的开关与计数（线程里那份）；线程没开过时用主进程记着的设置值拼一个。 */
    audioUnblockStatus: () => (
      worker
        ? request('audio-unblock-get-status')
        : Promise.resolve(readAudioUnblockEnabled() ? { enabled: true, unavailable: true } : { enabled: false, unavailable: true })
    ),
    /** 切换内置音源：写进主进程的设置，并把新的值同步给线程。返回新的状态。 */
    setAudioUnblockEnabled: async (enabled) => {
      const next = enabled === true;
      writeAudioUnblockEnabled(next);
      if (!worker) return next ? { enabled: true, unavailable: true } : { enabled: false, unavailable: true };
      return request('audio-unblock-set-enabled', { enabled: next });
    },
  };
}

module.exports = {
  createNeteaseApiHost,
};
