import assert from 'node:assert/strict'
import test from 'node:test'
import { buildConfig, isLoopbackUrl, parseEnvContent } from '../config.js'
import { resolveOpenAiEndpoint } from '../agent/llmClient.js'

test('parseEnvContent parses export prefixes, comments, and quoted values', () => {
  const parsed = parseEnvContent(`
    # comment
    XIAOWEN_PORT=9000
    export XIAOWEN_MODEL_NAME="gpt-4o-mini"
    XIAOWEN_MODEL_API_KEY='sk-test-123'
    EMPTY_KEY=
  `)
  assert.equal(parsed.XIAOWEN_PORT, '9000')
  assert.equal(parsed.XIAOWEN_MODEL_NAME, 'gpt-4o-mini')
  assert.equal(parsed.XIAOWEN_MODEL_API_KEY, 'sk-test-123')
  assert.equal(parsed.EMPTY_KEY, '')
})

test('buildConfig uses generic defaults and composes Postgres URL from POSTGRES_* vars', () => {
  const cfg = buildConfig({
    CIV6_ADVISOR_WINDOWS_HOST: 'gaming-pc',
    POSTGRES_USER: 'alice',
    POSTGRES_PASSWORD: 'secret',
    POSTGRES_HOST: 'db.local',
    POSTGRES_PORT: '5432',
    POSTGRES_DB: 'civ6',
  })
  assert.equal(cfg.defaultGameHost, 'gaming-pc')
  assert.equal(cfg.modelBaseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(cfg.modelName, 'local-model')
  assert.equal(cfg.modelPreset, 'local-model')
  assert.equal(cfg.modelSendExtendedParams, true)
  assert.equal(cfg.databaseUrl, 'postgresql://alice:secret@db.local:5432/civ6')
})

test('buildConfig supports remote HTTPS OpenAI-compatible model and disables extended params by default', () => {
  const cfg = buildConfig({
    XIAOWEN_MODEL_BASE_URL: 'https://api.example.com/v1/',
    XIAOWEN_MODEL_API_KEY: 'test-key',
    XIAOWEN_MODEL_NAME: 'deepseek-reasoner',
    XIAOWEN_MODEL_MAX_CONCURRENCY: '4',
    DATABASE_URL: 'postgresql://override@localhost:5432/custom',
  })
  assert.equal(cfg.modelBaseUrl, 'https://api.example.com/v1')
  assert.equal(cfg.modelHost, 'api.example.com')
  assert.equal(cfg.modelPort, 443)
  assert.equal(cfg.modelApiKey, 'test-key')
  assert.equal(cfg.modelPreset, 'deepseek-reasoner')
  assert.equal(cfg.modelMaxConcurrency, 4)
  assert.equal(cfg.modelSendExtendedParams, false)
  assert.equal(cfg.databaseUrl, 'postgresql://override@localhost:5432/custom')
  assert.equal(isLoopbackUrl(cfg.modelBaseUrl), false)
  assert.equal(isLoopbackUrl('http://127.0.0.1:8080/v1'), true)
})

test('resolveOpenAiEndpoint handles bare hosts, /v1 paths, and full endpoint URLs', () => {
  assert.equal(
    resolveOpenAiEndpoint('http://127.0.0.1:8080', 'chat/completions'),
    'http://127.0.0.1:8080/v1/chat/completions',
  )
  assert.equal(
    resolveOpenAiEndpoint('https://api.openai.com/v1', 'chat/completions'),
    'https://api.openai.com/v1/chat/completions',
  )
  assert.equal(
    resolveOpenAiEndpoint('https://api.openai.com/v1/chat/completions', 'models'),
    'https://api.openai.com/v1/models',
  )
  assert.equal(
    resolveOpenAiEndpoint('http://127.0.0.1:11434/v1', 'models'),
    'http://127.0.0.1:11434/v1/models',
  )
})
