<script setup>
/**
 * 尚未实现的里程碑占位页。
 * 明确写出"什么时候可用"，避免用户以为是坏掉了。
 */
defineProps({
  title: { type: String, required: true },
  milestone: { type: String, required: true },
  description: { type: String, default: '' },
  features: { type: Array, default: () => [] },
});
</script>

<template>
  <section>
    <header class="page-head">
      <h1>{{ title }}</h1>
      <p class="muted">{{ description }}</p>
    </header>

    <article class="card">
      <p>
        <span class="badge warn">尚未开放</span>
        <span class="muted" style="margin-left: 8px">计划在 <strong>{{ milestone }}</strong> 交付</span>
      </p>
      <ul class="feature-list">
        <li v-for="feature in features" :key="feature">{{ feature }}</li>
      </ul>
    </article>
  </section>
</template>

<style scoped>
.page-head {
  margin-bottom: 18px;
}

.page-head h1 {
  margin: 0 0 4px;
  font-size: 20px;
}

.page-head p {
  margin: 0;
  font-size: 13px;
}

.feature-list {
  margin: 12px 0 0;
  padding-left: 20px;
  color: var(--text-dim);
  font-size: 13px;
}

.feature-list li {
  margin-bottom: 4px;
}
</style>
