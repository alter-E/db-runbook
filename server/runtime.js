/**
 * 进程级运行时状态（启动时间、当前实例信息）。
 * 独立成文件，避免 index.js <-> app.js <-> routes 之间循环依赖。
 */
export const APP_STARTED_AT = new Date().toISOString();
