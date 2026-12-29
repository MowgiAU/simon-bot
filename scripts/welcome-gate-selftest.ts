import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PermissionsBitField, type GuildMember, type Interaction } from 'discord.js';
import { LevelingPlugin } from '../src/bot/plugins/LevelingPlugin';
import { WelcomeGatePlugin } from '../src/bot/plugins/WelcomeGatePlugin';
import type { IPluginContext } from '../src/bot/types/plugin';

async function setup(t: TestContext, savedRoles: string[] | null, initialRoles: string[] = [], earnedRoles: string[] = []) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const settings = {
        enabled: true,
        verifiedRoleId: 'verified',
        unverifiedRoleId: 'unverified',
        questions: ['Do you accept the rules?'],
    };
    const roles = new Set(initialRoles);
    const availableRoles = new Map(['verified', 'unverified', 'reward', 'onboarding'].map(id => [
        id, { id, position: 1, managed: false, permissions: new PermissionsBitField() },
    ]));
    const guild = {
        id: 'guild',
        name: 'Test Guild',
        roles: { cache: availableRoles },
        members: { me: { roles: { highest: { position: 10 } } } },
    };
    const member = {
        id: 'member',
        guild,
        user: { bot: false, username: 'member', tag: 'member', createDM: async () => { throw new Error('DMs closed'); } },
        roles: {
            get cache() { return new Map([...roles].map(id => [id, availableRoles.get(id)])); },
            async add(input: string | string[] | { id: string }) {
                for (const role of Array.isArray(input) ? input : [input]) {
                    roles.add(typeof role === 'string' ? role : role.id);
                }
            },
            async remove(id: string) { roles.delete(id); },
            async set(ids: string[]) {
                roles.clear();
                for (const id of ids) roles.add(id);
            },
        },
    } as unknown as GuildMember;
    const context = {
        client: { guilds: { cache: new Map() } },
        logger: { info() {}, error(_message: string, error: unknown) { throw error; } },
        db: {
            welcomeGateSettings: { findUnique: async () => settings },
            member: { findUnique: async () => savedRoles && ({
                stickyRoles: savedRoles, earnedRoles, guild: { welcomeGateSettings: settings },
            }) },
            levelingSettings: { findUnique: async () => ({ id: 'leveling' }) },
            levelRoleReward: { findMany: async () => earnedRoles.map(roleId => ({ roleId })) },
        },
    } as unknown as IPluginContext;
    const gate = new WelcomeGatePlugin();
    const leveling = new LevelingPlugin();
    await gate.initialize(context);
    await leveling.initialize(context);
    t.after(() => leveling.shutdown());

    async function clickVerify() {
        let openedModal = false;
        let reply: string | undefined;
        await gate.onInteractionCreate({
            guildId: guild.id, member, customId: 'welcome_verify_btn', isButton: () => true,
            showModal: async () => { openedModal = true; },
            reply: async ({ content }: { content: string }) => { reply = content; },
        } as unknown as Interaction);
        return { openedModal, reply };
    }

    async function submitVerification(answer: string) {
        let reply: string | undefined;
        await gate.onInteractionCreate({
            guildId: guild.id, guild, member, customId: 'welcome_verify_modal',
            isButton: () => false, isModalSubmit: () => true, deferReply: async () => {},
            fields: { fields: [{ value: answer }] },
            editReply: async ({ content }: { content: string }) => { reply = content; },
        } as unknown as Interaction);
        return reply;
    }

    return { gate, leveling, member, roles, availableRoles, clickVerify, submitVerification };
}

test('returning verified member keeps other roles and clears the gate', async t => {
    const { gate, leveling, member, roles, clickVerify } = await setup(
        t, ['verified', 'reward'], ['onboarding'],
    );
    await gate.onGuildMemberAdd(member);
    assert.ok(roles.has('unverified'));
    await leveling.onGuildMemberAdd(member);
    assert.deepEqual(roles, new Set(['onboarding', 'verified', 'reward']));
    assert.equal((await clickVerify()).reply, 'You are already verified!');
});

test('first-time member can still complete verification', async t => {
    const { gate, leveling, member, roles, clickVerify, submitVerification } = await setup(t, null);
    await gate.onGuildMemberAdd(member);
    await leveling.onGuildMemberAdd(member);
    assert.deepEqual(roles, new Set(['unverified']));
    assert.ok((await clickVerify()).openedModal);
    await submitVerification('yes');
    assert.deepEqual(roles, new Set(['verified']));
});

test('a verified member joining with the role is kept out of the gate', async t => {
    const { gate, member, roles } = await setup(t, null, ['verified']);
    await gate.onGuildMemberAdd(member);
    assert.deepEqual(roles, new Set(['verified']));
});

test('a verified role that cannot be restored leaves the returning member gated', async t => {
    const { gate, leveling, member, roles, availableRoles, clickVerify } = await setup(t, ['verified', 'reward']);
    availableRoles.get('verified')!.managed = true;
    await gate.onGuildMemberAdd(member);
    await leveling.onGuildMemberAdd(member);
    assert.deepEqual(roles, new Set(['unverified', 'reward']));
    assert.ok((await clickVerify()).openedModal);
});

test('a conflicting snapshot or earned reward alone cannot restore verification', async t => {
    const cases = [
        { name: 'conflicting roles', savedRoles: ['verified', 'unverified'] },
        { name: 'earned verification role with no saved verification', savedRoles: ['unverified'] },
    ];
    for (const { name, savedRoles } of cases) {
        await t.test(name, async subtest => {
            const { gate, leveling, member, roles, clickVerify } = await setup(subtest, savedRoles, [], ['verified', 'reward']);
            await gate.onGuildMemberAdd(member);
            await leveling.onGuildMemberAdd(member);
            assert.deepEqual(roles, new Set(['unverified', 'reward']));
            assert.ok((await clickVerify()).openedModal);
        });
    }
});

test('members already stuck with both roles can verify again', async t => {
    const { roles, clickVerify, submitVerification } = await setup(t, null, ['verified', 'unverified']);
    assert.ok((await clickVerify()).openedModal);
    assert.match(await submitVerification('no') ?? '', /Verification failed/);
    assert.deepEqual(roles, new Set(['verified', 'unverified']));
    assert.match(await submitVerification('yes') ?? '', /Verification successful/);
    assert.deepEqual(roles, new Set(['verified']));
});
