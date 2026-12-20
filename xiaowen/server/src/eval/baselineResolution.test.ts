import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolveEffectivePlannedBaseline } from '../execution/executor.js'

describe('resolveEffectivePlannedBaseline', () => {
  it('updates set_production baseline after a confirmed non-append replacement in the same city', () => {
    const prior = [
      {
        action_code: 'research',
        execution_status: 'confirmed',
        parameters: { item: 'TECH_WRITING' },
        verification_evidence: { after_research: 'TECH_WRITING' },
      },
      {
        action_code: 'set_production',
        execution_status: 'confirmed',
        parameters: { city_id: 65536, item: 'UNIT_BUILDER' },
        verification_evidence: {
          city_id: '65536',
          before: 'BUILDING_MONUMENT',
          after: 'UNIT_BUILDER',
        },
      },
    ]

    const effective = resolveEffectivePlannedBaseline(
      'set_production',
      { city_id: 65536, item: 'BUILDING_GRANARY', append: true },
      'BUILDING_MONUMENT',
      prior
    )
    assert.equal(effective, 'UNIT_BUILDER')
  })

  it('keeps the original front-of-queue baseline when a prior append step leaves it unchanged', () => {
    const prior = [
      {
        action_code: 'set_production',
        execution_status: 'confirmed',
        parameters: { city_id: 65536, item: 'UNIT_BUILDER', append: true },
        verification_evidence: {
          city_id: '65536',
          before: 'BUILDING_MONUMENT',
          after: 'BUILDING_MONUMENT',
        },
      },
    ]

    const effective = resolveEffectivePlannedBaseline(
      'set_production',
      { city_id: 65536, item: 'BUILDING_GRANARY', append: true },
      'BUILDING_MONUMENT',
      prior
    )
    assert.equal(effective, 'BUILDING_MONUMENT')
  })

  it('ignores unconfirmed prior steps and steps for other cities', () => {
    const prior = [
      {
        action_code: 'set_production',
        execution_status: 'rejected',
        parameters: { city_id: 65536, item: 'UNIT_BUILDER' },
      },
      {
        action_code: 'set_production',
        execution_status: 'confirmed',
        parameters: { city_id: 99999, item: 'UNIT_SLINGER' },
        verification_evidence: { city_id: '99999', after: 'UNIT_SLINGER' },
      },
    ]

    const effective = resolveEffectivePlannedBaseline(
      'set_production',
      { city_id: 65536, item: 'BUILDING_GRANARY', append: true },
      'BUILDING_MONUMENT',
      prior
    )
    assert.equal(effective, 'BUILDING_MONUMENT')
  })

  it('falls back to prior non-append item when verification_evidence.after is absent', () => {
    const prior = [
      {
        action_code: 'set_production',
        execution_status: 'confirmed',
        parameters: { city_id: 65536, item: 'UNIT_BUILDER' },
      },
    ]

    const effective = resolveEffectivePlannedBaseline(
      'set_production',
      { city_id: 65536, item: 'BUILDING_GRANARY', append: true },
      'BUILDING_MONUMENT',
      prior
    )
    assert.equal(effective, 'UNIT_BUILDER')
  })

  it('updates research and civic baselines after confirmed prior changes', () => {
    assert.equal(
      resolveEffectivePlannedBaseline('research', { item: 'TECH_MINING' }, 'TECH_POTTERY', [
        {
          action_code: 'research',
          execution_status: 'confirmed',
          parameters: { item: 'TECH_WRITING' },
          verification_evidence: { after_research: 'TECH_WRITING' },
        },
      ]),
      'TECH_WRITING'
    )
    assert.equal(
      resolveEffectivePlannedBaseline('civic', { item: 'CIVIC_CRAFTSMANSHIP' }, 'CIVIC_CODE_OF_LAWS', [
        {
          action_code: 'civic',
          execution_status: 'confirmed',
          parameters: { item: 'CIVIC_STATE_WORKFORCE' },
          verification_evidence: { after_civic: 'CIVIC_STATE_WORKFORCE' },
        },
      ]),
      'CIVIC_STATE_WORKFORCE'
    )
  })

  it('leaves unrelated actions untouched', () => {
    assert.equal(
      resolveEffectivePlannedBaseline('end_turn', {}, 'BASE', [
        {
          action_code: 'set_production',
          execution_status: 'confirmed',
          parameters: { city_id: 65536, item: 'UNIT_BUILDER' },
        },
      ]),
      'BASE'
    )
  })
})
