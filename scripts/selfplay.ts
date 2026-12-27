/**
 * 自对弈 / 档位对比基准（纯 Node，无第三方依赖）。
 *
 * 用法：
 *   node --experimental-strip-types scripts/selfplay.ts
 *   node --experimental-strip-types scripts/selfplay.ts --difficulty hard --games 4 --plies 160 --seed 100
 *   node --experimental-strip-types scripts/selfplay.ts --difficulty normal --opponent easy --games 6
 *   pnpm selfplay -- --difficulty hard --games 2
 *
 * 参数：
 *   -d, --difficulty <easy|normal|hard>  红黑双方默认档位（默认 normal）
 *   -o, --opponent   <easy|normal|hard>  对手档位；给出后红黑交替执先，用来做档位对比
 *   -g, --games      <N>                 对局数（默认 2）
 *   -p, --plies      <N>                 每局最大手数（默认 160，到达上限判未完成/和）
 *   -s, --seed       <N>                 基准种子（默认 20261227）；第 g 局用 seed+g
 *   -m, --mode       <standard|mixed|fog> 玩法（默认 standard）
 *       --budget     <N>                 覆盖每步 nodeBudget
 *       --time-limit <ms>                覆盖每步 timeLimitMs
 *       --free-time                      忽略档位时限（只受节点预算约束，结果可完全复现）
 *   -h, --help                           显示帮助
 *
 * 输出：每局结果（种子、双方档位、手数、胜方与原因、耗时），按档位汇总的手数 / 平均与最大单步耗时 /
 * 平均节点数 / 平均世界数，以及总耗时。迷雾玩法复刻场景的重试循环（被真实棋盘拒绝时沿候选顺延）。
 *
 * 说明：源码是 TypeScript 且内部使用无扩展名导入，脚本在 Node ≥ 22.15 上用 `module.registerHooks`
 * 把 `./x` 解析到 `x.ts` 后动态加载；Node 24 直接运行无需任何额外参数（除 --experimental-strip-types）。
 */

import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import type { AiDecision, AiOptions } from '../src/ai/index';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      let base: string | null = null;
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
        base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      } else if (specifier.startsWith('/')) {
        base = specifier;
      } else if (specifier.startsWith('file:')) {
        base = fileURLToPath(specifier);
      }
      if (base !== null) {
        for (const candidate of [base + '.ts', path.join(base, 'index.ts')]) {
          if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      throw error;
    }
  },
});

type Difficulty = 'easy' | 'normal' | 'hard';
type GameMode = 'standard' | 'mixed' | 'fog';

interface Args {
  difficulty: Difficulty;
  opponent: Difficulty | null;
  games: number;
  plies: number;
  seed: number;
  mode: GameMode;
  budget: number | null;
  timeLimit: number | null;
  freeTime: boolean;
}

const HELP = `揭棋 AI 自对弈 / 档位对比基准

用法: node --experimental-strip-types scripts/selfplay.ts [options]

  -d, --difficulty <easy|normal|hard>   红黑双方默认档位（默认 normal）
  -o, --opponent   <easy|normal|hard>   对手档位（给出后红黑交替执先做对比）
  -g, --games      <N>                  对局数（默认 2）
  -p, --plies      <N>                  每局最大手数（默认 160）
  -s, --seed       <N>                  基准种子（默认 20261227）
  -m, --mode       <standard|mixed|fog> 玩法（默认 standard）
      --budget     <N>                  覆盖每步 nodeBudget
      --time-limit <ms>                 覆盖每步 timeLimitMs
      --free-time                       忽略档位时限（只受节点预算约束，可复现）
  -h, --help                            显示帮助
`;

function parseArgs(argv: string[]): Args {
  const args: Args = {
    difficulty: 'normal',
    opponent: null,
    games: 2,
    plies: 160,
    seed: 20261227,
    mode: 'standard',
    budget: null,
    timeLimit: null,
    freeTime: false,
  };
  const tier = (value: string | undefined): Difficulty => {
    if (value === 'easy' || value === 'normal' || value === 'hard') return value;
    throw new Error(`未知难度 "${value ?? ''}"（可选 easy | normal | hard）`);
  };
  const num = (value: string | undefined, name: string): number => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error(`参数 ${name} 需要一个数字，收到 "${value ?? ''}"`);
    return Math.floor(parsed);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--') continue; // `pnpm selfplay -- --difficulty ...` forwards the separator verbatim
    const value = (): string | undefined => argv[++i];
    switch (arg) {
      case '-h':
      case '--help':
        console.log(HELP);
        process.exit(0);
        break;
      case '-d':
      case '--difficulty':
        args.difficulty = tier(value());
        break;
      case '-o':
      case '--opponent':
        args.opponent = tier(value());
        break;
      case '-g':
      case '--games':
        args.games = Math.max(1, num(value(), '--games'));
        break;
      case '-p':
      case '--plies':
        args.plies = Math.max(1, num(value(), '--plies'));
        break;
      case '-s':
      case '--seed':
        args.seed = num(value(), '--seed') >>> 0;
        break;
      case '-m':
      case '--mode': {
        const mode = value();
        if (mode !== 'standard' && mode !== 'mixed' && mode !== 'fog') {
          throw new Error(`未知玩法 "${mode ?? ''}"（可选 standard | mixed | fog）`);
        }
        args.mode = mode;
        break;
      }
      case '--budget':
        args.budget = Math.max(1, num(value(), '--budget'));
        break;
      case '--time-limit':
        args.timeLimit = Math.max(1, num(value(), '--time-limit'));
        break;
      case '--free-time':
        args.freeTime = true;
        break;
      default:
        throw new Error(`未知参数 "${arg}"（--help 查看用法）`);
    }
  }
  return args;
}

interface TierStats {
  moves: number;
  totalMs: number;
  maxMs: number;
  totalNodes: number;
  totalWorlds: number;
  totalDepth: number;
}

interface GameRecord {
  index: number;
  seed: number;
  redTier: Difficulty;
  blackTier: Difficulty;
  plies: number;
  result: string;
  detail: string;
  wallMs: number;
}

const MODE_LABEL: Record<GameMode, string> = { standard: '标准', mixed: '混斗', fog: '迷雾' };
const TIER_LABEL: Record<Difficulty, string> = { easy: '简单', normal: '普通', hard: '困难' };

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const aiUrl = new URL('../src/ai/index.ts', import.meta.url).href;
  const rulesUrl = new URL('../src/core/rules.ts', import.meta.url).href;
  const ai = (await import(aiUrl)) as typeof import('../src/ai/index');
  const { JieqiGame } = (await import(rulesUrl)) as typeof import('../src/core/rules');

  const tiers: Partial<Record<Difficulty, TierStats>> = {};
  const ensure = (tier: Difficulty): TierStats =>
    (tiers[tier] ??= { moves: 0, totalMs: 0, maxMs: 0, totalNodes: 0, totalWorlds: 0, totalDepth: 0 });
  const records: GameRecord[] = [];
  const startedAt = Date.now();
  let totalNodes = 0;

  for (let g = 0; g < args.games; g++) {
    const seed = (args.seed + g) >>> 0;
    // Alternating colours when comparing two tiers: even games difficulty = red, odd games opponent = red.
    const swap = args.opponent !== null && g % 2 === 1;
    const redTier = swap ? (args.opponent as Difficulty) : args.difficulty;
    const blackTier = swap ? args.difficulty : (args.opponent ?? args.difficulty);
    const game = JieqiGame.create({ mode: args.mode, seed });
    const gameStarted = Date.now();
    let plies = 0;
    while (!game.result && plies < args.plies) {
      const tier = game.sideToMove === 'red' ? redTier : blackTier;
      const options: AiOptions = {
        difficulty: tier,
        seed: (((seed * 1000 + plies) >>> 0) ^ 0x9e3779b9) >>> 0,
      };
      if (args.budget !== null) options.nodeBudget = args.budget;
      if (args.timeLimit !== null) options.timeLimitMs = args.timeLimit;
      if (args.freeTime) options.timeLimitMs = 2_147_000_000;
      const decision: AiDecision | null = ai.chooseMove(game, options);
      if (!decision) break;
      let chosen = decision.move;
      // Standard / mixed: the decision must already be a move the rules accept. Fog: the decision is
      // legal on the AI's fogged view only; mirror GameScene's retry loop to find the first candidate
      // the real board accepts, falling back to the real move list.
      if (!game.isSelectable(chosen)) {
        if (args.mode !== 'fog') {
          throw new Error(`seed ${seed} ply ${plies}: AI 给出了不可选中的着法 ${decision.notation}`);
        }
        const retry = decision.candidates.find((candidate) => game.isSelectable(candidate.move));
        chosen = retry?.move ?? game.selectableMoves()[0] ?? chosen;
      }
      if (!game.isSelectable(chosen)) break;
      game.apply(chosen);
      plies += 1;
      const stat = ensure(tier);
      stat.moves += 1;
      stat.totalMs += decision.elapsedMs;
      stat.maxMs = Math.max(stat.maxMs, decision.elapsedMs);
      stat.totalNodes += decision.nodes;
      stat.totalWorlds += decision.worlds;
      stat.totalDepth += decision.depth;
      totalNodes += decision.nodes;
    }
    const wallMs = Date.now() - gameStarted;
    const result = game.result;
    let outcome: string;
    let detail: string;
    if (result) {
      outcome = result.winner === null ? '和棋' : `${TIER_LABEL[result.winner === 'red' ? redTier : blackTier]}（${COLOR_LABEL[result.winner]}）胜`;
      detail = `${result.kind} · ${result.text}`;
    } else {
      outcome = '未完成';
      detail = `达到 ${args.plies} 手上限`;
    }
    const record: GameRecord = {
      index: g + 1,
      seed,
      redTier,
      blackTier,
      plies,
      result: outcome,
      detail,
      wallMs,
    };
    records.push(record);
    console.log(
      `第 ${g + 1}/${args.games} 局  seed=${seed}  红=${TIER_LABEL[redTier]} 黑=${TIER_LABEL[blackTier]}  ${plies} 手  ${outcome}（${detail}）  ${(wallMs / 1000).toFixed(1)}s`,
    );
  }

  const totalMs = Date.now() - startedAt;
  console.log('');
  console.log(`== 汇总 · ${MODE_LABEL[args.mode]} · 共 ${args.games} 局 · 总耗时 ${(totalMs / 1000).toFixed(1)}s ==`);
  if (args.opponent !== null) {
    let aWins = 0;
    let bWins = 0;
    let draws = 0;
    for (const r of records) {
      const winnerTier =
        r.result === '未完成' || r.result.startsWith('和棋')
          ? null
          : r.result.startsWith(TIER_LABEL[r.redTier])
            ? r.redTier
            : r.blackTier;
      if (winnerTier === null) draws += 1;
      else if (winnerTier === args.difficulty) aWins += 1;
      else bWins += 1;
    }
    console.log(
      `对局比分：${TIER_LABEL[args.difficulty]} ${aWins} 胜 / ${TIER_LABEL[args.opponent]} ${bWins} 胜 / 和或未完成 ${draws}`,
    );
  }
  for (const tier of ['easy', 'normal', 'hard'] as const) {
    const stat = tiers[tier];
    if (!stat || stat.moves === 0) continue;
    const avgMs = stat.totalMs / stat.moves;
    const avgNodes = stat.totalNodes / stat.moves;
    console.log(
      `  ${TIER_LABEL[tier]}：${stat.moves} 步  平均 ${avgMs.toFixed(1)} ms/步（最大 ${stat.maxMs} ms）  平均 ${Math.round(avgNodes)} 节点/步（共 ${stat.totalNodes}）  平均世界 ${(stat.totalWorlds / stat.moves).toFixed(1)}  平均深度 ${(stat.totalDepth / stat.moves).toFixed(2)}`,
    );
  }
  console.log(`  合计：${totalNodes} 节点，平均 ${((totalNodes / Math.max(1, totalMs)) * 1000).toFixed(0)} 节点/秒（墙钟）`);
}

const COLOR_LABEL: Record<string, string> = { red: '红方', black: '黑方' };

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
