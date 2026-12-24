import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'net-forge',
    description: '跨域代发与接口调试工具（按域授权，后台代发绕过预检与 CORS）',
    permissions: [
      'storage',
      'scripting',
      'declarativeNetRequestWithHostAccess',
      'activeTab',
    ],
    optional_host_permissions: ['<all_urls>'],
    action: {
      default_title: 'net-forge',
    },
  },
});
