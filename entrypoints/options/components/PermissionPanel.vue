<script setup lang="ts">
import { computed, ref } from 'vue';

const props = defineProps<{
  grantedOrigins: string[];
  hasFullInject: boolean;
}>();

const emit = defineEmits<{
  requestInject: [];
  requestOrigin: [origin: string];
  revoke: [originOrPattern: string];
}>();

const manualOrigin = ref('');
const error = ref('');

const sorted = computed(() => {
  // 全网通配排最前，其余按字母排序
  return [...props.grantedOrigins].sort((a, b) => {
    const aw = a.includes('*') ? 0 : 1;
    const bw = b.includes('*') ? 0 : 1;
    return aw !== bw ? aw - bw : a.localeCompare(b);
  });
});

function labelFor(p: string): { title: string; desc: string } {
  if (p === 'http://*/*' || p === 'https://*/*') {
    return {
      title: p,
      desc: '网页注入权限（允许在对应协议的网页中拦截 fetch / XHR）',
    };
  }
  if (p.startsWith('http://*') || p.startsWith('https://*')) {
    return { title: p, desc: '通配域权限（既可用于注入也可用于接口代发）' };
  }
  return { title: p, desc: '站点权限（既可注入该域网页，也可代发请求到该域接口）' };
}

function submitManual() {
  error.value = '';
  let raw = manualOrigin.value.trim();
  if (!raw) return;
  if (!raw.includes('://')) raw = `http://${raw}`;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    emit('requestOrigin', `${u.protocol}//${u.host}`);
    manualOrigin.value = '';
  } catch {
    error.value = '请输入合法的域名或 URL，例如 http://api.example.com:8080';
  }
}
</script>

<template>
  <div>
    <div class="info-card" :class="{ active: hasFullInject }">
      <div class="info-main">
        <div class="info-title">
          网页拦截注入权限
          <span class="badge" :class="hasFullInject ? 'badge-green' : 'badge-amber'">
            {{ hasFullInject ? '全网已开启' : '未全量开启' }}
          </span>
        </div>
        <p class="info-desc">
          扩展需要在「前端网页」中运行脚本才能接管 fetch / XHR。开启此项即授予
          <code>http://*/*</code> 和 <code>https://*/*</code> 的 host 权限（仅用于注入脚本，不命中规则的请求仍然直连，不经过扩展）。
        </p>
      </div>
      <button v-if="!hasFullInject" class="btn btn-primary" @click="emit('requestInject')">
        授权所有网页注入权限
      </button>
    </div>

    <div class="manual-card">
      <h3>添加站点权限（接口代发 / 单页注入）</h3>
      <p class="info-desc">
        按域申请精确权限。对目标接口域名授权后，扩展后台才能免 CORS 代发该域请求；对前端网页域名授权后，扩展才能注入该网页。
      </p>
      <div class="manual-form">
        <input
          v-model="manualOrigin"
          class="input"
          placeholder="例如 http://api.localhost:8787 或 https://api.example.com"
          @keydown.enter="submitManual"
        />
        <button class="btn btn-primary" @click="submitManual">申请授权</button>
      </div>
      <div v-if="error" class="err-msg">{{ error }}</div>
      <div class="port-note">
        说明：不显式写端口（如 <code>http://localhost/*</code>）将覆盖 localhost 所有端口；显式指定端口（如 <code>http://localhost:8787/*</code>）只覆盖该端口。
      </div>
    </div>

    <div class="list-card">
      <div class="list-header">
        <h3 style="margin: 0">已授予的站点权限（{{ sorted.length }}）</h3>
      </div>
      <div v-if="sorted.length === 0" class="empty">尚未授予任何站点权限（当前扩展处于完全零干预状态）。</div>
      <ul v-else class="perm-list">
        <li v-for="p in sorted" :key="p" class="perm-item">
          <div>
            <div class="perm-title mono">{{ labelFor(p).title }}</div>
            <div class="perm-desc">{{ labelFor(p).desc }}</div>
          </div>
          <button class="btn btn-sm btn-danger" @click="emit('revoke', p)">撤销</button>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.info-card {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 16px 20px;
  background: #fff;
  border: 1px solid #fcd34d;
  border-radius: 10px;
  padding: 18px 20px;
  margin-bottom: 16px;
}
.info-main {
  flex: 1;
  min-width: 220px;
}
.info-card.active {
  border-color: #86efac;
  background: #f0fdf4;
}
.info-title {
  font-weight: 700;
  font-size: 15px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.info-desc {
  color: #475569;
  font-size: 13px;
  line-height: 1.6;
  margin: 8px 0 0;
}
code {
  background: #f1f5f9;
  padding: 1px 5px;
  border-radius: 4px;
  font-family: ui-monospace, monospace;
  font-size: 12px;
}
.manual-card,
.list-card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 18px 20px;
  margin-bottom: 16px;
}
h3 {
  margin: 0 0 8px;
  font-size: 15px;
}
.manual-form {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 12px;
}
.manual-form .input {
  flex: 1;
  min-width: 200px;
}
.port-note {
  margin-top: 10px;
  font-size: 12px;
  color: #64748b;
}
.err-msg {
  color: #b91c1c;
  font-size: 12px;
  margin-top: 8px;
}
.list-header {
  margin-bottom: 12px;
}
.empty {
  color: #94a3b8;
  font-size: 13px;
  padding: 12px 0;
}
.perm-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.perm-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 12px 0;
  border-top: 1px solid #f1f5f9;
}
.perm-item > div {
  min-width: 0;
}
.perm-title {
  font-weight: 600;
  font-size: 14px;
  word-break: break-all;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.perm-desc {
  font-size: 12px;
  color: #64748b;
  margin-top: 2px;
}
</style>
