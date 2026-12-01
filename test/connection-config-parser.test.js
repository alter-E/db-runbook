import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseConnectionConfig } from '../web/src/utils/connection-config-parser.js';

test('识别 obclient 命令中的 OceanBase Oracle 模式连接', () => {
  const passwordWithHashes = ['REad', 'user', '', '123'].join('#');
  const parsed = parseConnectionConfig(
    `obclient -h192.0.2.10 -P2883 -uapp_user@tenant#cluster -p'${passwordWithHashes}' -Ac`,
  );

  assert.equal(parsed.type, 'oceanbase');
  assert.equal(parsed.host, '192.0.2.10');
  assert.equal(parsed.port, 2883);
  assert.equal(parsed.username, 'app_user@tenant#cluster');
  assert.equal(parsed.password, passwordWithHashes);
  assert.equal(parsed.options.compatibilityMode, 'oracle');
});

test('识别 Spring YAML 中的 OceanBase JDBC 配置', () => {
  const parsed = parseConnectionConfig(
    `datasource:
  oceanbase:
    url: jdbc:oceanbase://192.0.2.20:2883/appdb?serverTimezone=UTC
    username: app_user@tenant#cluster
    password: {{SECRET_example}}
    driver-class-name: com.oceanbase.jdbc.Driver
`,
    { filename: 'application.yaml' },
  );

  assert.equal(parsed.type, 'oceanbase');
  assert.equal(parsed.host, '192.0.2.20');
  assert.equal(parsed.port, 2883);
  assert.equal(parsed.database, 'appdb');
  assert.equal(parsed.username, 'app_user@tenant#cluster');
  assert.equal(parsed.password, '{{SECRET_example}}');
  assert.equal(parsed.options.compatibilityMode, 'oracle');
  assert.equal(parsed.options.timezone, 'UTC');
});

test('识别 PostgreSQL URI 与 schema 参数', () => {
  const parsed = parseConnectionConfig(
    'postgresql://app:p%40ss%21@192.0.2.8:5432/orders?currentSchema=public&sslmode=require',
  );

  assert.equal(parsed.type, 'postgres');
  assert.equal(parsed.host, '192.0.2.8');
  assert.equal(parsed.port, 5432);
  assert.equal(parsed.username, 'app');
  assert.equal(parsed.password, 'p@ss!');
  assert.equal(parsed.database, 'orders');
  assert.equal(parsed.options.schema, 'public');
  assert.equal(parsed.options.ssl, true);
});

test('识别 MySQL 命令行与默认端口', () => {
  const parsed = parseConnectionConfig('mysql -h db.example.com -u root -p password -D appdb');

  assert.equal(parsed.type, 'mysql');
  assert.equal(parsed.host, 'db.example.com');
  assert.equal(parsed.port, 3306);
  assert.equal(parsed.username, 'root');
  assert.equal(parsed.password, 'password');
  assert.equal(parsed.database, 'appdb');
});

test('识别 SQL Server JDBC URL', () => {
  const parsed = parseConnectionConfig(
    'jdbc:sqlserver://192.0.2.30:1433;databaseName=appdb;encrypt=true;trustServerCertificate=true',
  );

  assert.equal(parsed.type, 'mssql');
  assert.equal(parsed.host, '192.0.2.30');
  assert.equal(parsed.port, 1433);
  assert.equal(parsed.database, 'appdb');
  assert.equal(parsed.options.encrypt, true);
  assert.equal(parsed.options.trustServerCertificate, true);
});

test('识别 key=value properties 配置', () => {
  const parsed = parseConnectionConfig(`url=jdbc:mysql://192.0.2.9:3307/demo?useSSL=true&serverTimezone=Asia/Shanghai
username=report
password=hello`);

  assert.equal(parsed.type, 'mysql');
  assert.equal(parsed.host, '192.0.2.9');
  assert.equal(parsed.port, 3307);
  assert.equal(parsed.database, 'demo');
  assert.equal(parsed.options.ssl, true);
  assert.equal(parsed.options.timezone, 'Asia/Shanghai');
});
