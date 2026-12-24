import { installPageProxyHook } from '@/lib/bridge-main';

export default defineContentScript({
  registration: 'runtime',
  world: 'MAIN',
  allFrames: true,
  runAt: 'document_start',
  main() {
    installPageProxyHook();
  },
});
