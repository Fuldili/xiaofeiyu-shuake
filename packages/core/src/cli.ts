#!/usr/bin/env node
/**
 * 不启动 Electron 就能跑 core —— 出问题时先在这里复现。
 *
 *   node dist/cli.js doctor
 *   node dist/cli.js catalog chaoxing
 *   node dist/cli.js catalog yuketang --visible
 *   node dist/cli.js login chaoxing
 */
import { ensureDirs } from './paths';
import { setLogSink, setQuiet } from './log';
import * as service from './service';
import { asCoreError } from './errors';
import { runCourse } from './adapters/chaoxing/runner';
import { runCourse as runYuketangCourse, fetchChapter as fetchYuketangChapter } from './adapters/yuketang/runner';

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (const a of argv) {
    if (a.startsWith('--')) {
      const body = a.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) flags[body.slice(0, eq)] = body.slice(eq + 1);
      else flags[body] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function pad(s: string, width: number): string {
  // 中文按两个宽度算，表格才不会歪
  let w = 0;
  for (const ch of s) w += /[\u4e00-\u9fa5\uff00-\uffef]/.test(ch) ? 2 : 1;
  return s + ' '.repeat(Math.max(0, width - w));
}

async function cmdDoctor(): Promise<void> {
  const info = await service.getInfo();
  console.log('core       ' + info.version);
  console.log('node       ' + info.node);
  console.log('data dir   ' + info.dataDir);
  console.log('browser    ' + (info.browser ? info.browser.kind + '  ' + info.browser.path + '  (' + info.browser.source + ')' : '未找到'));
  console.log('platforms  ' + info.platforms.join(', '));
}

async function cmdCatalog(platform: string, flags: Record<string, string | boolean>): Promise<void> {
  if (!platform) throw new Error('用法: catalog <chaoxing|yuketang> [--visible] [--keep]');
  const cat = await service.listCatalog(platform, {
    visible: flags.visible === true,
    keepOpen: flags.keep === true,
  });
  console.log('');
  console.log(cat.courses.length + ' 门课程   账号: ' + cat.account + '   ' + cat.fetchedAt);
  console.log('');
  console.log(pad('#', 4) + pad('课程', 40) + pad('进度', 14) + 'id');
  cat.courses.forEach((c, i) => {
    const prog = c.progress ? c.progress.done + '/' + c.progress.total + ' ' + c.progress.pct + '%' : '-';
    console.log(pad(String(i + 1), 4) + pad(c.name, 40) + pad(prog, 14) + c.id);
  });
}

async function cmdLogin(platform: string): Promise<void> {
  if (!platform) throw new Error('用法: login <chaoxing|yuketang>');
  const r = await service.login(platform);
  console.log('登录完成 ' + (r.account || ''));
}

async function cmdStates(): Promise<void> {
  const states = await service.getStates();
  for (const s of states) {
    console.log(s.platform + '  ' + (s.loggedIn ? 'chrome 运行中' : '未启动') + '  缓存 ' +
      (s.catalog ? s.catalog.courses.length + ' 门 / ' + s.catalogAt : '无'));
  }
}

function num(v: string | boolean | undefined): number | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

async function cmdRun(platform: string, flags: Record<string, string | boolean>): Promise<void> {
  if (platform !== 'chaoxing' && platform !== 'yuketang') {
    throw new Error('用法: run <chaoxing|yuketang> --course=<id|名称> --max=N [--visible]');
  }
  if (platform === 'yuketang') { await cmdRunYuketang(flags); return; }

  const courseArg = typeof flags.course === 'string' ? flags.course.trim() : '';
  if (!courseArg) {
    throw new Error('用法: run chaoxing --course=<COURSE_ID> --max=2 [--rate=4] [--stall=420] [--visible]');
  }

  const cat = service.getCachedCatalog('chaoxing') || await service.listCatalog('chaoxing', {});
  const hit = cat.courses.find(c =>
    c.ref.courseid === courseArg || c.id === courseArg || c.name.includes(courseArg),
  );
  if (!hit) throw new Error('课表里找不到课程: ' + courseArg);

  const ac = new AbortController();
  let interrupts = 0;
  let abortTimer: NodeJS.Timeout | null = null;
  const onSigint = () => {
    interrupts++;
    if (interrupts === 1) {
      console.log('\n收到 Ctrl+C，正在收尾（再按一次强制退出）…');
      ac.abort();
      // goto 最长 90s，超时前主动关浏览器，保证 Ctrl+C 是「秒退」而不是「等 90 秒」
      abortTimer = setTimeout(() => { void service.closePlatform('chaoxing').catch(() => { }); }, 2000);
    } else {
      console.log('强制退出');
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);

  // 默认无窗口：headless 连任务栏图标都没有，页面再怎么 window.focus() 也拉不起任务栏
  const headless = flags.visible !== true;
  console.log('课程 ' + hit.name + '   courseid=' + hit.ref.courseid + '  clazzid=' + hit.ref.clazzid);
  console.log('模式 ' + (headless ? 'headless（无窗口，任务栏不会有图标）' : '可见窗口'));
  const session = await service.openSessionFor('chaoxing', flags.visible === true, headless);
  try {
    const r = await runCourse(session, {
      courseid: hit.ref.courseid,
      clazzid: hit.ref.clazzid,
      cpi: hit.ref.cpi,
      name: hit.name,
    }, {
      max: num(flags.max),
      rate: num(flags.rate),
      stallSec: num(flags.stall),
      noProgressSec: num(flags['no-progress']),
      signal: ac.signal,
      withWork: flags['with-work'] === true,
      onProgress: (p) => console.log('  [' + p.done + '/' + p.total + '] ' + p.current),
    });

    const fmtSec = (s: number) => Math.floor(s / 60) + 'm' + String(Math.round(s % 60)).padStart(2, '0') + 's';
    console.log('');
    console.log('结果  成功 ' + r.done + '  跳过 ' + r.skipped + '  失败 ' + r.failed + '  用时 ' + fmtSec(r.elapsedSec));
    if (r.before && r.after) {
      console.log('进度  ' + r.before.done + '/' + r.before.total + '  →  ' + r.after.done + '/' + r.after.total +
        '   (+' + (r.after.done - r.before.done) + ')');
    }
    if (!r.finished) console.log('（被中断，未跑完本轮计划）');
  } finally {
    process.off('SIGINT', onSigint);
    if (abortTimer) clearTimeout(abortTimer);
    await service.closePlatform('chaoxing').catch(() => { });
  }
}

/** 雨课堂：打开视频页拿模板心跳，然后伪造 cp 推到底（不需要真实播放） */
async function cmdRunYuketang(flags: Record<string, string | boolean>): Promise<void> {
  const courseArg = typeof flags.course === 'string' ? flags.course.trim() : '';
  if (!courseArg) throw new Error('用法: run yuketang --course=<classroomId|课名片段> --max=2');

  const cat = service.getCachedCatalog('yuketang') || await service.listCatalog('yuketang', {});
  const hit = cat.courses.find(c =>
    String(c.ref.classroomId) === courseArg || c.id === courseArg || c.name.includes(courseArg));

  const ac = new AbortController();
  let interrupts = 0;
  let abortTimer: NodeJS.Timeout | null = null;
  const onSigint = () => {
    interrupts++;
    if (interrupts === 1) {
      console.log('\n收到 Ctrl+C，正在收尾…');
      ac.abort();
      abortTimer = setTimeout(() => { void service.closePlatform('yuketang').catch(() => { }); }, 2000);
    } else { process.exit(130); }
  };
  process.on('SIGINT', onSigint);

  const headless = flags.visible !== true;
  const course = { classroomId: hit ? String(hit.ref.classroomId) : courseArg, name: hit ? hit.name : '' };
  console.log('课程 ' + (course.name || course.classroomId) + '  classroomId=' + course.classroomId);
  console.log('模式 ' + (headless ? 'headless（无窗口）' : '可见窗口'));

  const session = await service.openSessionFor('yuketang', flags.visible === true, headless);
  const t0 = Date.now();
  try {
    const r = await runYuketangCourse(session, course, {
      max: num(flags.max),
      signal: ac.signal,
      onLog: (level, msg) => console.log('  [' + level + '] ' + msg),
    });
    const fmtSec = (s: number) => Math.floor(s / 60) + 'm' + String(Math.round(s % 60)).padStart(2, '0') + 's';
    console.log('');
    console.log('结果  成功 ' + r.done + '  失败 ' + r.failed + '  用时 ' + fmtSec((Date.now() - t0) / 1000));
    if (!r.finished) console.log('（被中断）');
  } finally {
    process.off('SIGINT', onSigint);
    if (abortTimer) clearTimeout(abortTimer);
    await service.closePlatform('yuketang').catch(() => { });
  }
}

/** 扫一遍课表里所有课程的任务点，打印 videos / pending */
async function cmdEstimate(platform: string): Promise<void> {
  if (platform !== 'yuketang') throw new Error('目前 estimate 只支持 yuketang');
  const cat = service.getCachedCatalog('yuketang') || await service.listCatalog('yuketang', {});
  const session = await service.openSessionFor('yuketang', false, true);
  try {
    console.log(pad('classroomId', 12) + pad('课程', 34) + pad('视频', 6) + '待完成');
    for (const c of cat.courses) {
      const id = String(c.ref.classroomId);
      try {
        const ch = await fetchYuketangChapter(session, { classroomId: id, name: c.name });
        console.log(pad(id, 12) + pad((ch.courseName || c.name).slice(0, 32), 34) +
          pad(String(ch.leaves.length), 6) + ch.pending.length);
      } catch (e) {
        console.log(pad(id, 12) + pad(c.name.slice(0, 32), 34) + '  ERR ' + String((e as Error).message).slice(0, 40));
      }
    }
  } finally {
    await service.closePlatform('yuketang').catch(() => { });
  }
}

async function main(): Promise<void> {
  ensureDirs();
  setLogSink(null);
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (flags.quiet === true) setQuiet(true);

  switch (cmd) {
    case 'doctor': await cmdDoctor(); break;
    case 'catalog': await cmdCatalog(positional[1], flags); break;
    case 'login': await cmdLogin(positional[1]); break;
    case 'states': await cmdStates(); break;
    case 'close': await service.closePlatform(positional[1]); break;
    case 'run': await cmdRun(positional[1], flags); break;
    case 'estimate': await cmdEstimate(positional[1]); break;
    case undefined:
    case 'help':
      console.log('xiaofeiyu core\n\n  doctor\n  catalog <platform> [--visible] [--keep]\n  login <platform>\n  states\n  close <platform>\n  run <chaoxing|yuketang> --course=<id|名称> --max=N [--rate=4] [--visible]\n  estimate yuketang\n\n  run 默认 headless；加 --visible 才会开窗口');
      break;
    default:
      throw new Error('未知命令: ' + cmd);
  }
}

main()
  .catch((e) => {
    const err = asCoreError(e);
    console.error('\n[' + err.code + '] ' + err.message + (err.hint ? '\n提示: ' + err.hint : ''));
    process.exitCode = 1;
  })
  .finally(async () => {
    await service.shutdown().catch(() => { });
  });
