// List of modules denied in the Code Mode sandbox (SEC-02, ADR-0004).
// Node 22's mode permission does not restrict the network: the modules that open it are blocked,
// those who run processes or code (child_process, worker_threads, cluster, vm, inspector)
// and 'module' (which would allow to record own hooks and skip this list).
export const DENIED = new Set([
  'net',
  'http',
  'https',
  'http2',
  'tls',
  'dgram',
  'dns',
  'child_process',
  'worker_threads',
  'cluster',
  'vm',
  'inspector',
  'module',
]);

export function bareName(specifier) {
  const raw = String(specifier).replace(/^node:/, '');
  return raw.split('/')[0];
}

export function deniedError(base) {
  const err = new Error(`E_POLICY: module '${base}' is not allowed in Code Mode`);
  err.code = 'E_POLICY';
  return err;
}
