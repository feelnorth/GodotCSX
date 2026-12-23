const assert = require('node:assert/strict');

function verifyAotRuntime(events, registrations, variant) {
    const records = events.filter(message => message.startsWith('GODOTCSX_AOT_REGISTERED_COUNT='));
    assert.equal(records.length, 1, 'Expected exactly one runtime AOT registration record');
    const match = records[0].match(/^GODOTCSX_AOT_REGISTERED_COUNT=(\d+) managed=([01])$/);
    assert(match, 'Invalid runtime AOT registration record');
    const count = Number(match[1]);
    const managed = Number(match[2]);
    assert.equal(count, registrations.length, 'Runtime AOT registration count differs from generated driver');
    assert.equal(managed, variant === 'aot' || variant === 'aot-strip' ? 1 : 0, 'Unexpected managed AOT registration flag');
    if (variant === 'aot' || variant === 'aot-strip') {
        assert(registrations.includes('mono_aot_module_GodotCSX_Stage0_Managed_info'));
    } else {
        assert.equal(count, 0, 'Interpreter must not register AOT modules');
    }
    return { count, managed, marker: records[0] };
}

module.exports = { verifyAotRuntime };
