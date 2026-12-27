/**
 * SpamGuard self-test — `npm run spamguard:test`
 *
 * Drives the real SpamGuardPlugin with synthetic messages and stubbed Discord/Prisma
 * objects, so detection can be verified without posting anything to a live server.
 * Settings below mirror production (5 attachments/15s, 3 channels/30s, timeout 120m,
 * Moderators + Staff exempt) — change them here to check a config before shipping it.
 */
import { SpamGuardPlugin } from '../src/bot/plugins/SpamGuardPlugin';

const GUILD = 'guild-test';
const MOD_ROLE = 'role-moderators';

const incidents: any[] = [];
const learnedHashes: any[] = [];
const deleted: string[] = [];
let actions: string[] = [];
let phrases: any[] = [];
let blockedHashes: string[] = [];

const settings: any = {
    guildId: GUILD, enabled: true,
    attachmentLimit: 5, attachmentWindowSec: 15,
    channelSpreadLimit: 3, channelSpreadWindowSec: 30,
    action: 'timeout', timeoutMinutes: 120,
    alertChannelId: null,
    exemptRoles: [MOD_ROLE],
};

const db: any = {
    spamGuardSettings: { findUnique: async () => settings, create: async () => settings },
    guild: { upsert: async () => ({}) },
    spamBlockedPhrase: { findMany: async () => phrases, updateMany: async () => ({}) },
    spamImageHash: {
        findMany: async () => blockedHashes.map(h => ({ hash: h })),
        updateMany: async () => ({}),
        upsert: async ({ create }: any) => { learnedHashes.push(create); return create; },
        deleteMany: async () => ({ count: 0 }),
    },
    spamGuardIncident: {
        create: async ({ data }: any) => { const i = { id: 'inc' + incidents.length, ...data }; incidents.push(i); return i; },
        update: async () => ({}), findUnique: async () => null,
    },
};

const plugin = new SpamGuardPlugin();
(plugin as any).initialize({
    client: { channels: { fetch: async () => null }, guilds: { cache: new Map() } },
    db,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    plugins: { get: () => null },
    logAction: async () => {},
    config: {}, api: {},
});

let seq = 0;
function makeMessage(o: {
    id?: string;
    content?: string;
    channelId?: string;
    attachments?: number;
    attachmentName?: string;
    attachmentPrefix?: string;
    member?: boolean;
    admin?: boolean;
    roles?: string[];
    embeds?: any[];
}) {
    const id = o.id ?? 'm' + (++seq);
    const atts = new Map<string, any>();
    for (let i = 0; i < (o.attachments || 0); i++) {
        atts.set(`${o.attachmentPrefix ?? id}-${i}`, {
            name: o.attachmentName ?? 'file.bin',
            contentType: 'application/octet-stream',
        });
    }
    const roleCache = new Map<string, any>();
    for (const r of o.roles || []) roleCache.set(r, { id: r });
    const member: any = {
        id: 'u1',
        user: { tag: 'suspect#0001', username: 'suspect', id: 'u1' },
        roles: { cache: roleCache },
        permissions: { has: () => !!o.admin },
        moderatable: true, kickable: true, bannable: true,
        timeout: async () => { actions.push('timeout'); },
        kick: async () => { actions.push('kick'); },
    };
    return {
        id,
        content: o.content ?? '',
        channelId: o.channelId ?? 'c1',
        guildId: GUILD,
        guild: { id: GUILD, channels: { cache: new Map() }, members: { fetch: async () => member, ban: async () => { actions.push('ban'); } } },
        author: { bot: false, id: 'u1', tag: 'suspect#0001' },
        member: o.member === false ? null : member,
        attachments: atts,
        embeds: o.embeds ?? [],
        deletable: true,
        delete: async () => { deleted.push(id); },
    } as any;
}

function reset() {
    incidents.length = 0; learnedHashes.length = 0; deleted.length = 0;
    actions = []; phrases = []; blockedHashes = [];
    (plugin as any).activity = new Map();
    (plugin as any).phraseCache = new Map();
    (plugin as any).settingsCache = new Map();
    (plugin as any).hashCache = new Map();
}

let failures = 0;
function check(name: string, pass: boolean, detail = '') {
    if (!pass) failures++;
    console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
}
const triggers = () => incidents.map(i => i.triggerType).join(',') || 'nothing fired';

(async () => {
    const SPAM = 'FREE NITRO GIVEAWAY claim yours now at discord.gg/freenitro quick';

    console.log('\nCatches spam:');

    reset();
    for (const c of ['c1', 'c2', 'c3']) await plugin.onMessageCreate(makeMessage({ content: SPAM, channelId: c }));
    check('same message pasted into 3 channels', incidents.some(i => i.triggerType === 'duplicate_crosspost'), triggers());
    check('  → all 3 copies queued for deletion', (incidents[0]?.messageIds || []).length === 3);
    check('  → 120m timeout applied', actions.includes('timeout'));

    reset();
    for (let i = 0; i < 5; i++) await plugin.onMessageCreate(makeMessage({ content: 'look', channelId: 'c1', attachments: 1 }));
    check('5 attachments inside 15s', incidents.some(i => i.triggerType === 'attachment_flood'), triggers());

    reset();
    for (const c of ['c1', 'c2', 'c3']) await plugin.onMessageCreate(makeMessage({ content: 'pic ' + c, channelId: c, attachments: 1 }));
    check('attachments spread over 3 channels', incidents.length > 0, triggers());

    console.log('\nSees through obfuscation:');

    const OBFUSCATED: [string, string][] = [
        ['spaced out letters', 'join d i s c o r d . g g /x now'],
        ['cyrillic homoglyphs', 'join \u0501is\u0441ord.gg/x now'],
        ['fullwidth characters', 'join \uff44\uff49\uff53\uff43\uff4f\uff52\uff44\uff0e\uff47\uff47/x'],
        ['zero-width joiners', 'join disc\u200bord.gg/x now'],
        ['leetspeak', 'join d1sc0rd.gg/x now'],
    ];
    for (const [label, text] of OBFUSCATED) {
        reset();
        phrases = [{ phrase: 'discord.gg', isRegex: false, caseSensitive: false }];
        await plugin.onMessageCreate(makeMessage({ content: text }));
        check(label, incidents.some(i => i.triggerType === 'blocked_phrase'), triggers());
    }

    reset();
    phrases = [{ phrase: 'discord.gg', isRegex: false, caseSensitive: false }];
    await plugin.onMessageCreate(makeMessage({ content: 'hey', embeds: [{ title: 'Nitro', description: 'go to discord.gg/x', fields: [] }] }));
    check('phrase hidden inside an embed', incidents.some(i => i.triggerType === 'blocked_phrase'), triggers());

    console.log('\nChecks edited messages:');

    reset();
    phrases = [{ phrase: 'discord.gg', isRegex: false, caseSensitive: false }];
    const uncached = makeMessage({ member: false });
    await plugin.onMessageUpdate(
        { ...uncached, partial: true },
        { ...uncached, content: 'discord.gg is a blocked test phrase' },
    );
    check('edit of an uncached post (member not resolved by gateway)', incidents.some(i => i.triggerType === 'blocked_phrase'), triggers());

    reset();
    const originals = ['first draft about guitars', 'second draft about drums', 'third draft about bass']
        .map((content, i) => makeMessage({ content, channelId: `c${i + 1}` }));
    for (const post of originals) await plugin.onMessageCreate(post);
    for (const post of originals) await plugin.onMessageUpdate(post, { ...post, content: SPAM });
    check('edited text is scanned for duplicate crossposts', incidents[0]?.triggerType === 'duplicate_crosspost', triggers());
    check('all edited copies are queued for removal', originals.every(post => incidents[0]?.messageIds.includes(post.id)));

    reset();
    const firstCopy = makeMessage({ content: SPAM, channelId: 'c1' });
    await plugin.onMessageCreate(firstCopy);
    await plugin.onMessageCreate(makeMessage({ content: SPAM, channelId: 'c2' }));
    await plugin.onMessageUpdate(firstCopy, { ...firstCopy, content: 'a different message about guitar pedals' });
    await plugin.onMessageCreate(makeMessage({ content: SPAM, channelId: 'c3' }));
    check('only the latest text for a message counts toward crossposts', incidents.length === 0, triggers());

    reset();
    for (const channelId of ['c1', 'c2', 'c3']) {
        const original = makeMessage({ channelId, content: 'draft' });
        await plugin.onMessageCreate(original);
        await plugin.onMessageUpdate(original, makeMessage({ id: original.id, channelId, attachments: 1 }));
    }
    check('attachment-only edits are scanned for channel spread', incidents[0]?.triggerType === 'channel_spread', triggers());

    reset();
    let revised = makeMessage({ content: 'attachment caption', attachments: 1 });
    await plugin.onMessageCreate(revised);
    for (let i = 0; i < settings.attachmentLimit; i++) {
        const next = makeMessage({ id: revised.id, content: `caption revision ${i}`, attachments: 1, attachmentPrefix: `revision-${i}` });
        await plugin.onMessageUpdate(revised, next);
        revised = next;
    }
    check('repeated edits to one message count once toward attachment limits', incidents.length === 0, triggers());

    reset();
    phrases = [{ phrase: 'blocked-fixture', isRegex: false, caseSensitive: false }];
    const withoutFile = makeMessage({ content: 'draft' });
    await plugin.onMessageUpdate(withoutFile, makeMessage({ id: withoutFile.id, attachments: 1, attachmentName: 'blocked-fixture.bin' }));
    check('an attachment-only edit is checked against the phrase blocklist', incidents[0]?.triggerType === 'blocked_phrase', triggers());

    console.log('\nLeaves legitimate members alone:');

    reset();
    await plugin.onMessageCreate(makeMessage({ content: 'anyone know a good reverb for vocals', channelId: 'c1' }));
    await plugin.onMessageCreate(makeMessage({ content: 'that snare sounds amazing honestly', channelId: 'c2' }));
    await plugin.onMessageCreate(makeMessage({ content: 'im working on a new track tonight', channelId: 'c3' }));
    check('chatting in 3 channels (different text)', incidents.length === 0, triggers());

    reset();
    await plugin.onMessageCreate(makeMessage({ content: 'thanks!', channelId: 'c1' }));
    await plugin.onMessageCreate(makeMessage({ content: 'thanks!', channelId: 'c2' }));
    await plugin.onMessageCreate(makeMessage({ content: 'thanks!', channelId: 'c3' }));
    check('short repeated replies ("thanks!") stay under the length floor', incidents.length === 0, triggers());

    reset();
    phrases = [{ phrase: 'discord.gg', isRegex: false, caseSensitive: false }];
    await plugin.onMessageCreate(makeMessage({ content: 'a genuine sentence about guitars and mixing' }));
    check('ordinary sentence does not match the blocklist', incidents.length === 0, triggers());

    console.log('\nExemptions (why testing with your own account proves nothing):');

    reset();
    phrases = [{ phrase: 'discord.gg', isRegex: false, caseSensitive: false }];
    await plugin.onMessageCreate(makeMessage({ content: 'join discord.gg/x', admin: true }));
    check('administrator is exempt', incidents.length === 0, triggers());

    reset();
    phrases = [{ phrase: 'discord.gg', isRegex: false, caseSensitive: false }];
    await plugin.onMessageCreate(makeMessage({ content: 'join discord.gg/x', roles: [MOD_ROLE] }));
    check('bypass role is exempt', incidents.length === 0, triggers());

    await plugin.shutdown();
    console.log(`\n${failures === 0 ? 'All checks passed.' : failures + ' CHECK(S) FAILED.'}\n`);
    process.exit(failures === 0 ? 0 : 1);
})();
