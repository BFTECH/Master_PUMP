import assert from 'assert';
import {
  dailyTopTraderCron,
  buildFreeChannelInvite,
  PRO_UPGRADE_URL,
} from '../../workers/DailyTopTraderCron';
import SystemConfig from '../../models/SystemConfig';
import FomoIdentity from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

/**
 * The daily #1 Top Trader post must reach BOTH channels: the PRO/VIP channel
 * (unchanged) and the public FREE channel, where it carries the invitation to
 * PRO. These tests pin the routing and the funnel, not the copy-trading numbers.
 */
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const VIP_CHAT = '-100V1P0000000';
const FREE_CHAT = '-100FREE000000';

const sends: Array<{ chatId: string; text: string; urls: string[] }> = [];

const fakeTelegram = {
  sendMessage: async (chatId: string, text: string, opts?: any) => {
    const rows = opts?.reply_markup?.inline_keyboard || [];
    const urls = rows.flatMap((r: any[]) => r.map((b) => b.url).filter(Boolean));
    sends.push({ chatId, text, urls });
    return { message_id: 1 } as any;
  },
};

const stubs: any[] = [];
function stubObj(obj: any, method: string, fakeFn: any) {
  const original = obj[method];
  obj[method] = fakeFn;
  stubs.push({ obj, method, original });
}
function restoreStubs() {
  while (stubs.length > 0) {
    const s = stubs.pop();
    s.obj[s.method] = s.original;
  }
}

async function runTests() {
  console.log('🧪 Starting DailyTopTraderCron Tests...');

  const originalFree = (config as any).fomoFreeChatId;

  try {
    // A wallet that clears the honest criterion: 5 live wins, 0 losses,
    // 100% coverage, active identity.
    const qualified = {
      fomoHandle: 'topguy',
      address: 'TopGuyWa11et111111111111111111111111111111',
      winsLive: 5,
      lossesLive: 0,
      evaluatedBuys: 5,
      unresolvedBuys: 0,
      avgRoiLive: 120,
      reputation: 'ELITE',
    };

    stubObj(SystemConfig, 'findOne', async () => ({ alertChannelId: VIP_CHAT }));
    stubObj(FomoIdentity, 'find', () => ({
      select: () => ({ lean: async () => [{ handle: 'topguy' }] }),
    }));
    stubObj(SmartWallet, 'find', () => ({
      sort: () => ({ lean: async () => [qualified] }),
    }));

    (config as any).fomoFreeChatId = FREE_CHAT;
    (dailyTopTraderCron as any).telegramClient = fakeTelegram;

    await dailyTopTraderCron.sendTopTraderRecommendation();

    // ── Test 1 - Both channels receive the post ──────────────────────────
    const chatIds = sends.map((s) => s.chatId);
    assert.deepStrictEqual(
      chatIds,
      [VIP_CHAT, FREE_CHAT],
      'Test 1: one send to VIP and one to FREE, in that order'
    );
    console.log('✅ Test 1 - The post is sent to both VIP and FREE');

    // ── Test 2 - The FREE copy carries the PRO invitation ─────────────────
    const free = sends.find((s) => s.chatId === FREE_CHAT)!;
    const vip = sends.find((s) => s.chatId === VIP_CHAT)!;
    assert.ok(free.text.includes('Join PRO'), 'Test 2: FREE text invites to PRO');
    assert.ok(free.text.includes('@Pump22_bot'), 'Test 2: FREE text names the PRO bot');
    assert.deepStrictEqual(free.urls, [PRO_UPGRADE_URL], 'Test 2: FREE copy has the PRO upgrade button');
    console.log('✅ Test 2 - The FREE copy carries the PRO invitation + button');

    // ── Test 3 - The VIP copy is NOT cluttered with the funnel ────────────
    assert.ok(!vip.text.includes('Join PRO'), 'Test 3: VIP copy has no free-channel funnel');
    assert.strictEqual(vip.urls.length, 0, 'Test 3: VIP copy keeps its original shape');
    assert.ok(vip.text.includes('ELITE TOP TRADER #1'), 'Test 3: VIP copy is the canonical post');
    console.log('✅ Test 3 - The VIP copy is unchanged (no funnel)');

    // ── Test 4 - Same alpha body in both, only the invite differs ─────────
    assert.ok(
      free.text.startsWith(vip.text),
      'Test 4: the FREE body is the VIP body plus the invite (no divergence)'
    );
    console.log('✅ Test 4 - FREE = VIP body + invite only');

    // ── Test 5 - The pure invite names PRO and its price tiers ────────────
    const invite = buildFreeChannelInvite();
    assert.ok(invite.includes('@Pump22_bot'), 'Test 5: invite points at the PRO bot');
    assert.ok(/PRO \$99/.test(invite), 'Test 5: invite states the PRO price');
    console.log('✅ Test 5 - The invite block is self-contained and names PRO');
  } finally {
    (config as any).fomoFreeChatId = originalFree;
    (dailyTopTraderCron as any).telegramClient = null;
    restoreStubs();
  }

  console.log('\n🎉 ALL DailyTopTraderCron TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
