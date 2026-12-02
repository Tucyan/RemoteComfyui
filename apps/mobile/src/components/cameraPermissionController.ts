type CameraPermission = { granted: boolean; canAskAgain: boolean };

export function createCameraPermissionController<T extends CameraPermission>(
  get: () => Promise<T>,
  request: () => Promise<T>,
  changed: (value: T | null) => void,
) {
  let active = false;
  let version = 0;
  let opening = 0;
  let pendingRequest: Promise<void> | null = null;
  let pendingRefresh = false;

  function requestOnce() {
    if (!active) return Promise.resolve();
    if (pendingRequest) return pendingRequest;
    const pending = run(request).then(async () => {
      while (active && pendingRequest === pending && pendingRefresh) {
        pendingRefresh = false;
        await run(get);
      }
    }).finally(() => {
      if (pendingRequest === pending) pendingRequest = null;
    });
    pendingRequest = pending;
    return pending;
  }

  async function run(method: () => Promise<T>, autoRequest = false) {
    if (!active) return;
    const current = ++version;
    try {
      const result = await method();
      if (!active || current !== version) return;
      changed(result);
      if (autoRequest && !result.granted && result.canAskAgain) await requestOnce();
    } catch {
      if (active && current === version) changed(null);
    }
  }

  return {
    open: async () => {
      active = true;
      const currentOpening = ++opening;
      if (pendingRequest) await pendingRequest;
      if (active && currentOpening === opening) await run(get, true);
    },
    refresh: async () => {
      if (pendingRequest) {
        pendingRefresh = true;
        await pendingRequest;
      } else {
        await run(get);
      }
    },
    retry: async () => { await requestOnce(); },
    close: () => { active = false; version++; opening++; pendingRefresh = false; },
  };
}
