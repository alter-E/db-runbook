import { onUnmounted, ref } from 'vue';

/**
 * 极简 hash 路由（无需 vue-router）：
 *   #/connections        -> { name: 'connections', params: [] }
 *   #/connections/3      -> { name: 'connections', params: ['3'] }
 * 视图内部自己决定是否需要 params，避免引入一个完整路由库。
 */
function parse(hash) {
  const raw = String(hash ?? '').replace(/^#\/?/, '');
  const [name = 'dashboard', ...params] = raw.split('/').filter(Boolean);
  return { name: name || 'dashboard', params };
}

export function useRouter() {
  const route = ref(parse(window.location.hash));

  const onHashChange = () => {
    route.value = parse(window.location.hash);
  };
  window.addEventListener('hashchange', onHashChange);
  onUnmounted(() => window.removeEventListener('hashchange', onHashChange));

  const push = (path) => {
    const next = path.startsWith('#') ? path : `#/${String(path).replace(/^\/+/, '')}`;
    if (window.location.hash === next) return;
    window.location.hash = next;
  };

  return { route, push };
}

export default useRouter;
