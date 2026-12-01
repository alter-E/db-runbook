<script setup>
/**
 * 应用外壳：左侧导航 + 视图切换（hash 路由）。
 */
import { computed, onMounted, ref } from 'vue';
import api from './api.js';
import { APP_NAME } from './constants.js';
import { useRouter } from './router.js';
import DashboardView from './views/DashboardView.vue';
import ConnectionsView from './views/ConnectionsView.vue';
import SqlQueryView from './views/SqlQueryView.vue';
import ScriptsView from './views/ScriptsView.vue';
import JobsView from './views/JobsView.vue';
import PlaceholderView from './views/PlaceholderView.vue';

const { route, push } = useRouter();

const NAV = [
  { name: 'dashboard', label: '仪表盘', icon: '▦' },
  { name: 'connections', label: '数据库连接', icon: '⛁' },
  { name: 'query', label: 'SQL 查询', icon: '⌘' },
  { name: 'scripts', label: '升级脚本', icon: '⌸' },
  { name: 'jobs', label: '升级任务', icon: '▶' },
];

const session = ref(null);
const healthy = ref(null);

const current = computed(() => route.value.name);

onMounted(async () => {
  try {
    session.value = await api.session();
    healthy.value = true;
  } catch {
    healthy.value = false;
  }
});

const navigate = (name) => push(`/${name}`);
</script>

<template>
  <div class="layout">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark">DR</span>
        <div>
          <strong>{{ APP_NAME }}</strong>
          <span class="brand-sub">数据库升级平台</span>
        </div>
      </div>

      <nav class="nav">
        <button
          v-for="item in NAV"
          :key="item.name"
          class="nav-item"
          :class="{ active: current === item.name }"
          @click="navigate(item.name)"
        >
          <span class="nav-icon">{{ item.icon }}</span>
          {{ item.label }}
        </button>
      </nav>

      <div class="sidebar-foot">
        <span class="badge" :class="healthy === false ? 'err' : 'ok'">
          <i class="dot"></i>{{ healthy === false ? '服务不可用' : '本地运行中' }}
        </span>
        <span v-if="session" class="muted small">v{{ session.version }} · PID {{ session.pid }}</span>
        <span class="muted small">仅监听 127.0.0.1</span>
      </div>
    </aside>

    <main class="content">
      <DashboardView v-if="current === 'dashboard'" />

      <ConnectionsView v-else-if="current === 'connections'" />

      <SqlQueryView v-else-if="current === 'query'" />

      <ScriptsView v-else-if="current === 'scripts'" />

      <JobsView v-else-if="current === 'jobs'" />

      <PlaceholderView
        v-else
        title="页面不存在"
        milestone="—"
        description="请从左侧导航选择功能"
        :features="[]"
      />
    </main>
  </div>
</template>

<style scoped>
.layout {
  display: flex;
  min-height: 100vh;
}

.sidebar {
  width: 220px;
  flex-shrink: 0;
  background: #fff;
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 18px 14px;
  position: sticky;
  top: 0;
  height: 100vh;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 6px 16px;
}

.brand-mark {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: linear-gradient(135deg, #2563eb, #4f46e5);
  color: #fff;
  font-weight: 700;
  font-size: 13px;
  display: grid;
  place-items: center;
}

.brand strong {
  display: block;
  font-size: 14px;
}

.brand-sub {
  font-size: 11px;
  color: var(--text-dim);
}

.nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: none;
  background: transparent;
  border-radius: 8px;
  font-size: 13px;
  font-family: inherit;
  color: var(--text);
  cursor: pointer;
  text-align: left;
}

.nav-item:hover {
  background: #f4f6f9;
}

.nav-item.active {
  background: #eef2ff;
  color: #3730a3;
  font-weight: 600;
}

.nav-icon {
  font-size: 13px;
  width: 16px;
  text-align: center;
  color: var(--text-dim);
}

.nav-item.active .nav-icon {
  color: #3730a3;
}

.sidebar-foot {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 6px 0;
  border-top: 1px solid var(--border);
}

.small {
  font-size: 11px;
}

.content {
  flex: 1;
  min-width: 0;
  padding: 26px 28px 60px;
  max-width: 1280px;
}
</style>
