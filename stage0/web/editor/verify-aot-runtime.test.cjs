const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyAotRuntime } = require('./verify-aot-runtime.cjs');
const registrations = ['mono_aot_module_GodotCSX_Stage0_Managed_info'];

test('accepts matching AOT and interpreter runtime records', () => {
    assert.equal(verifyAotRuntime(['GODOTCSX_AOT_REGISTERED_COUNT=1 managed=1'], registrations, 'aot').count, 1);
    assert.equal(verifyAotRuntime(['GODOTCSX_AOT_REGISTERED_COUNT=0 managed=0'], [], 'interpreter').count, 0);
});

test('rejects missing, duplicate, mismatched and malformed registration evidence', () => {
    for (const events of [[], ['GODOTCSX_AOT_REGISTERED_COUNT=0 managed=1'],
        ['GODOTCSX_AOT_REGISTERED_COUNT=1 managed=0'], ['GODOTCSX_AOT_REGISTERED_COUNT=invalid'],
        Array(2).fill('GODOTCSX_AOT_REGISTERED_COUNT=1 managed=1')]) {
        assert.throws(() => verifyAotRuntime(events, registrations, 'aot'));
    }
    assert.throws(() => verifyAotRuntime(['GODOTCSX_AOT_REGISTERED_COUNT=1 managed=1'], registrations, 'interpreter'));
});
