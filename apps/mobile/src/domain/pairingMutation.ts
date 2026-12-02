export function createPairingMutationRunner(report: (cause: unknown) => void) {
  let busy = false;
  return async function run<T>(operation: () => Promise<T>): Promise<T> {
    if (busy) {
      const error = new Error("另一项配对操作正在进行，请稍后重试");
      report(error);
      throw error;
    }
    busy = true;
    try {
      return await operation();
    } catch (cause) {
      report(cause);
      throw cause;
    } finally {
      busy = false;
    }
  };
}

export async function applyPairingChange(
  drafts: { clear(): Promise<void>; readonly session: number },
  changeCredentials: () => Promise<void>,
  renewSession: (session: number) => void,
  remount: () => void,
): Promise<void> {
  try {
    await drafts.clear();
    await changeCredentials();
    remount();
  } finally {
    renewSession(drafts.session);
  }
}
