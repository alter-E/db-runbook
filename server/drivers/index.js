/**
 * 驱动注册表。
 *
 * 新增一种数据库的完整步骤：
 *   1. 新建 server/drivers/xxx.js，导出 { type, label, fields, connect, test, ... }
 *   2. 在下面的 DRIVERS 里加一行
 * 前端表单、状态监测、任务引擎都会自动适配，无需改动其他代码。
 */
import { resolveFields } from './base.js';
import postgres from './postgres.js';
import mysql from './mysql.js';
import oceanbase from './oceanbase.js';
import mssql from './mssql.js';
import mongodb from './mongodb.js';
import sqlite from './sqlite.js';

/** 展示顺序经过安排：常用关系型在前，本地文件型最后 */
const DRIVERS = [postgres, mysql, oceanbase, mssql, mongodb, sqlite];

const registry = new Map(DRIVERS.map((driver) => [driver.type, driver]));

export const DRIVER_TYPES = DRIVERS.map((driver) => driver.type);

export function getDriver(type) {
  const driver = registry.get(String(type ?? '').toLowerCase());
  if (!driver) {
    const error = new Error(`不支持的数据库类型：${type}（可选：${DRIVER_TYPES.join(' / ')}）`);
    error.status = 400;
    throw error;
  }
  return driver;
}

export function hasDriver(type) {
  return registry.has(String(type ?? '').toLowerCase());
}

/**
 * 该类型的"库名"是否为本地文件路径。
 *
 * 非常重要：只有 SQLite 这类本地文件库的 database 字段是路径，
 * MySQL/PostgreSQL 等填的是库名（如 example_db）。
 * 曾经因为不加区分地对所有类型做路径解析，把 MySQL 的库名解析成了
 * <项目根>\example_db，导致报错
 *   "Access denied for user ... to database 'd:\...\example_db'"
 * 并且连接状态一直是离线。新增驱动时若是文件型数据库，记得在这里登记。
 */
const FILE_BASED_TYPES = new Set(['sqlite']);

export const isFileBasedType = (type) => FILE_BASED_TYPES.has(String(type ?? '').toLowerCase());

/**
 * 供前端渲染动态表单的驱动元数据。
 * @param {object} [config] 已有连接的配置，用于解析条件字段与动态默认值
 */
export function listDriverTypes(config) {
  return DRIVERS.map((driver) => ({
    type: driver.type,
    label: driver.label,
    description: driver.description ?? '',
    defaultPort: driver.defaultPort ?? null,
    dialect: driver.dialect ?? driver.type,
    capabilities: driver.capabilities ?? {},
    fields: resolveFields(driver, config ?? {}),
  }));
}

/** 单个驱动的元数据（含按 config 解析后的字段） */
export function driverMeta(type, config) {
  const driver = getDriver(type);
  return {
    type: driver.type,
    label: driver.label,
    description: driver.description ?? '',
    defaultPort: driver.defaultPort ?? null,
    dialect: driver.dialect ?? driver.type,
    capabilities: driver.capabilities ?? {},
    fields: resolveFields(driver, config ?? {}),
  };
}

/**
 * 用给定配置测试连通性，返回统一的健康检查结果。
 * 注意：这里不写库，只负责"连一次并报告"，落库由上层决定。
 */
export async function testConnection(type, config) {
  const driver = getDriver(type);
  const started = Date.now();
  try {
    const result = await driver.test(config ?? {});
    return {
      ok: Boolean(result.ok),
      serverVersion: result.serverVersion ?? null,
      latencyMs: Number(result.latencyMs ?? Date.now() - started),
      message: result.message ?? (result.ok ? '连接成功' : '连接失败'),
      extra: result.extra ?? {},
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      ok: false,
      serverVersion: null,
      latencyMs: Date.now() - started,
      message: err.message || String(err),
      extra: {},
      checkedAt: new Date().toISOString(),
    };
  }
}

export default {
  getDriver,
  hasDriver,
  isFileBasedType,
  listDriverTypes,
  driverMeta,
  testConnection,
  DRIVER_TYPES,
};
