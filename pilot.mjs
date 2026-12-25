#!/usr/bin/env node
/**
 * SkillHub 论文润色（zh-paper-polish，¥2.50）真人扫码试点
 * 作用：向 FC 取 402 账单 → 用本机 alipay-bot 生成支付宝收银台链接/二维码 → 轮询付款并取回成品
 * 用法：node pilot.mjs                 # 新开一单，出二维码并等待付款
 *       node pilot.mjs --probe-only    # 只验证 402 与账单，不发起付款
 *       node pilot.mjs --query <tradeNo>  # 已付款/超时后，用交易号取回成品
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SLUG = 'zh-paper-polish';
const NAME = '论文润色';
const PRICE = '2.50';
const FC = 'https://payskil-service-hpdbytzvro.cn-hangzhou.fcapp.run';
const URL = `${FC}/api/${SLUG}`;
const WORK = process.env.PILOT_DIR || 'C:\\skillhub-qr-pilot';
const INPUT = process.env.PILOT_INPUT ||
  '请润色这段论文摘要，保持原意，使表达更学术、逻辑更清楚：本文研究了一种新的推荐算法，实验结果显示该方法比原来的方法效果好很多，说明方法是有效的。';

function findBot() {
  const cands = [
    process.env.ALIPAY_BOT,
    'C:\\relay-agent\\alipay-bot-cli\\alipay-bot.exe',
    path.join(process.env.USERPROFILE || '', '.openclaw-autoclaw', 'alipay-bot-cli', 'bin', 'alipay-bot.exe'),
    path.join(process.env.USERPROFILE || '', '.alipay-bot-cli', 'bin', 'alipay-bot.exe'),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return 'alipay-bot';
}

function sh(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return { out: ((r.stdout || '') + (r.stderr || '')).trim(), status: r.status };
}

async function main() {
  const args = process.argv.slice(2);
  const qi = args.indexOf('--query');
  const bot = findBot();
  fs.mkdirSync(WORK, { recursive: true });
  const body = JSON.stringify({ input: INPUT });

  if (qi >= 0) {
    const trade = args[qi + 1];
    if (!trade) throw new Error('缺少交易号：node pilot.mjs --query <tradeNo>');
    return await queryUntilPaid(bot, trade, body);
  }

  const chk = sh(bot, ['check-wallet', '-o', 'json']);
  console.log('钱包状态：', chk.out.replace(/\s+/g, ' ').slice(0, 240));
  if (!chk.out.includes('bound') && !chk.out.includes('200')) {
    console.log('钱包未绑定：请先在 ECS 上完成一次买家钱包绑定（详见操作卡第 4 步）。');
    process.exit(2);
  }

  console.log('1) 向 FC 请求 402 账单…');
  const r = await fetch(URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const txt = await r.text();
  const pn = r.headers.get('payment-needed') || '';
  if (r.status !== 402 || !pn) {
    console.log('非预期响应', r.status, txt.slice(0, 300));
    process.exit(3);
  }
  let bill = {};
  try { bill = JSON.parse(txt); } catch {}
  console.log(`   HTTP 402，金额 ${bill.amount || PRICE} 元，商品 ${bill.goods_name || NAME}，订单 ${bill.out_trade_no || ''}`);
  const chFile = path.join(WORK, 'challenge.b64');
  fs.writeFileSync(chFile, pn, 'utf8');
  fs.writeFileSync(path.join(WORK, 'input.json'), body, 'utf8');
  if (args.includes('--probe-only')) {
    console.log('   probe-only 完成：账单已写入', chFile);
    return;
  }

  console.log('2) 用 alipay-bot 生成支付宝收银台链接…');
  const pay = sh(bot, [
    '402-buyer-pay', '-f', chFile, '-r', URL, '-m', 'POST', '-d', body,
    '-H', 'Content-Type: application/json', '-i', `购买「${NAME}」${PRICE} 元`,
    '-s', bill.out_trade_no || `pilot-${Date.now()}`, '-o', 'text',
  ]);
  const link = (pay.out.match(/https:\/\/u\.alipay\.cn\/\S+/) || [''])[0].replace(/[>)\]}\],.;:，。；、"']+$/, '');
  const trade = (pay.out.match(/20\d{20,}/) || [''])[0];
  if (!link || !trade) {
    console.log('未拿到付款链接或交易号，CLI 原始输出：\n' + pay.out.slice(0, 1500));
    process.exit(4);
  }
  fs.writeFileSync(path.join(WORK, 'pay-url.txt'), link + '\n', 'utf8');
  fs.writeFileSync(path.join(WORK, 'trade-no.txt'), trade + '\n', 'utf8');
  console.log(`   交易号：${trade}\n   收银台：${link}`);

  // 生成二维码 PNG（在线生成；失败不影响用链接付款）
  try {
    const qrUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=12&data=' + encodeURIComponent(link);
    const qrRes = await fetch(qrUrl, { signal: AbortSignal.timeout(15000) });
    if (qrRes.ok) {
      fs.writeFileSync(path.join(WORK, 'pay-qr.png'), Buffer.from(await qrRes.arrayBuffer()));
      console.log('   二维码已保存：' + path.join(WORK, 'pay-qr.png'));
    } else throw new Error('HTTP ' + qrRes.status);
  } catch (e) {
    console.log('   二维码在线生成失败（可直接用上面的链接）：' + e.message);
  }
  console.log('3) 请把 pay-qr.png 或收银台链接发给朋友，用支付宝扫码付款；本脚本每 6 秒查一次，最多等 10 分钟…');
  await queryUntilPaid(bot, trade, body);
}

async function queryUntilPaid(bot, trade, body) {
  for (let i = 1; i <= 100; i++) {
    const q = sh(bot, ['402-query-payment-status', '-t', trade, '-r', URL, '-m', 'POST', '-d', body,
      '-H', 'Content-Type: application/json', '-o', 'json']);
    let j = {};
    try { j = JSON.parse(q.out); } catch {}
    const rr = (j && j.resourceResponse) || {};
    const content = (rr.body && rr.body.content) || '';
    if ((j.success === true || rr.status === 200) && content) {
      const out = path.join(WORK, 'result.md');
      fs.writeFileSync(out, content, 'utf8');
      console.log(`\n✅ 支付已确认，成品已取回（${content.length} 字）`);
      console.log('已保存：' + out);
      console.log('--- 成品开头 ---\n' + content.slice(0, 700));
      return;
    }
    const err = (j.errorCode || j.code || q.out || '').toString().slice(0, 140);
    console.log(`   [${i}/100] 尚未到账/履约：${err}`);
    await new Promise((r) => setTimeout(r, 6000));
  }
  console.log('等待超时。付款可能已完成：请运行 node pilot.mjs --query ' + trade + ' 取回成品（不会重复扣费）。');
}

main().catch((e) => { console.error('ERROR:', e && e.message); process.exit(1); });
