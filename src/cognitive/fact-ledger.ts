import { DEFAULT_TAG_REGISTRY, type TagRegistry } from '../modding/tag-registry.js';
import type { GridPoint } from '../building/placement.js';
import type { GoalReceipts } from '../goal-receipts.js';
import type { TaskSnapshot } from '../task.js';

type Counts = Record<string, number>;
type Inventory = readonly { name?: string; count?: number }[] | Counts;
type Delivery = { player: string; item: string; count: number; tossedOnly: true; playerPickupConfirmed: false };
type Outcome = { status: 'ok' | 'failed'; operation?: string; item?: string; errorCode?: string; summary: string };
export type ActiveTarget = { operation: string; position?: GridPoint; targetRef?: string; face?: string };
export interface FactLedger {
  position?: GridPoint; dimension?: string; health?: number; food?: number;
  inventory: Counts; inventoryDeltaSinceGoal: Counts;
  activeAction: { running: boolean; skill?: string; isFollowing: boolean; activeTarget?: ActiveTarget };
  lastActionOutcome?: Outcome;
  recentUnconfirmedDeliveries: Delivery[];
  crafted: Counts;
  containers: { position: GridPoint; items: Counts }[];
  truncated?: boolean;
}
export interface FactLedgerInput {
  tagRegistry?: TagRegistry;
  snapshot: { position?: GridPoint; dimension?: string; health?: number; food?: number; inventory?: Inventory;
    entities?: readonly { username?: string; position?: GridPoint }[] };
  baselineInventory?: Inventory;
  activeAction?: { activeTarget?: ActiveTarget; running?: boolean; status?: string; skill?: string; operations?: readonly (string | { type: string })[] } | null;
  lastBatch?: TaskSnapshot | Record<string, unknown>;
  containers?: readonly { position: GridPoint; items?: Inventory; slots?: Inventory }[];
  receipts?: Partial<GoalReceipts>;
  confirmedPickups?: readonly { player: string; item: string; count: number }[];
}

const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const record = (x: unknown) => (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
const textField = (x: unknown, max = 40) => typeof x === 'string' ? x.replace(/[^a-zA-Z0-9_:.\-]/g, '').slice(0, max) : undefined;
const positionOf = (p: GridPoint) => ({ x: p.x, y: p.y, z: p.z });
function counts(inventory?: Inventory): Counts {
  const result = new Map<string, number>();
  const items = Array.isArray(inventory) ? inventory : Object.entries(inventory ?? {}).map(([name, count]) => ({ name, count }));
  for (const { name, count } of items) {
    if (typeof name !== 'string' || !name || !Number.isSafeInteger(count) || count <= 0) continue;
    result.set(name, (result.get(name) ?? 0) + count);
  }
  return Object.fromEntries(result);
}

function outcome(batch: FactLedgerInput['lastBatch']): Outcome | undefined {
  if (!batch) return;
  const event = record(batch);
  const task = event.kind === 'batch' ? record(event.data) : event;
  const steps = Array.isArray(task.stepResults) ? task.stepResults : [];
  const step = record(task.lastResult ?? steps.at(-1) ?? task);
  const effects = Array.isArray(step.partialEffects) ? step.partialEffects : [];
  const effect = record(effects.at(-1));
  const data = record(step.data), output = record(data.output), action = record(effect.data);
  const error = record(step.error ?? effect.error ?? task.error);
  const errorCode = textField(error.code ?? task.errorCode, 60);
  const status = task.state ?? step.status;
  const ok = ['ok', 'completed', 'succeeded'].includes(String(status)) && !errorCode
    && (!effect.status || effect.status === 'succeeded') && (!step.status || ['ok', 'succeeded'].includes(String(step.status)));
  if (!ok && !errorCode && !['error', 'failed', 'blocked', 'timeout', 'cancelled', 'partial'].includes(String(status))) return;
  const operation = textField(data.skillId ?? action.operation ?? data.operation ?? step.operation ?? task.skill ?? effect.type);
  return { status: ok ? 'ok' : 'failed', operation, errorCode,
    item: textField(action.item ?? output.item ?? data.item ?? task.item),
    summary: (operation ?? '操作') + (ok ? '已返回成功' : '未确认成功') };
}

// The compact projection is deliberately lossy. Check speech against all observed
// items when available, without serializing large inventories in the model prompt.
type ConfirmedDelivery = { player: string; item: string; count: number };
const fullEvidence = new WeakMap<FactLedger, {
  tagRegistry?: TagRegistry;
  inventory: Counts;
  delta: Counts;
  crafted: Counts;
  smelted: Counts;
  deposited: Counts;
  deliveries: Delivery[];
  confirmedDeliveries: ConfirmedDelivery[];
}>();

export function buildFactLedger(input: FactLedgerInput): FactLedger {
  const { snapshot, activeAction: active, receipts } = input;
  const inventory = counts(snapshot.inventory), before = counts(input.baselineInventory);
  const delta: Counts = {};
  if (input.baselineInventory && snapshot.inventory) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(inventory)])) {
      const change = (inventory[key] ?? 0) - (before[key] ?? 0);
      if (change) delta[key] = change;
    }
  }
  const running = active?.running !== false && (active?.status !== undefined ? active.status === 'running' : active?.running === true);
  const skill = textField(active?.skill);
  const isFollowing = running && (skill === 'follow_player_for'
    || !!active?.operations?.some(op => (typeof op === 'string' ? op : op.type) === 'follow'));
  const pickups = (input.confirmedPickups ?? []).map(p => ({ ...p }));
  const deliveries: Delivery[] = [];
  const confirmedDeliveries: ConfirmedDelivery[] = [];
  for (const d of receipts?.deliveries ?? []) {
    let count = d.count;
    let confirmed = 0;
    for (const p of pickups) {
      if (p.player !== d.player || p.item !== d.item || !(p.count > 0)) continue;
      const matched = Math.min(count, p.count);
      count -= matched;
      p.count -= matched;
      confirmed += matched;
    }
    if (confirmed > 0) confirmedDeliveries.push({ player: d.player.slice(0, 32), item: d.item.slice(0, 64), count: confirmed });
    if (count > 0) deliveries.push({ player: d.player.slice(0, 32), item: d.item.slice(0, 64), count,
      tossedOnly: true, playerPickupConfirmed: false });
  }
  const crafted = counts(receipts?.crafts?.map(c => ({ name: c.item, count: c.count })));
  const smelted = counts(receipts?.smelts?.map(s => ({ name: s.item, count: s.count })));
  const deposited = counts(receipts?.deposits?.map(d => ({ name: d.item, count: d.count })));
  const ledger: FactLedger = {
    position: snapshot.position && positionOf(snapshot.position),
    dimension: textField(snapshot.dimension), health: snapshot.health, food: snapshot.food,
    inventory: {}, inventoryDeltaSinceGoal: {}, activeAction: { running, skill, isFollowing,
      ...(running && active?.activeTarget ? { activeTarget: structuredClone(active.activeTarget) } : {}) },
    lastActionOutcome: outcome(input.lastBatch),
    recentUnconfirmedDeliveries: [], crafted: {}, containers: [],
  };
  fullEvidence.set(ledger, { tagRegistry: input.tagRegistry, inventory, delta, crafted, smelted, deposited, deliveries, confirmedDeliveries });
  function append<T>(values: T[], value: T) {
    values.push(value);
    if (size(ledger) > 1175) { values.pop(); ledger.truncated = true; }
  }
  function add(map: Counts, key: string, count: number) {
    if (Object.hasOwn(map, key)) return;
    map[key] = count;
    if (size(ledger) > 1175) { delete map[key]; ledger.truncated = true; }
  }
  if (deliveries.length) append(ledger.recentUnconfirmedDeliveries, deliveries.at(-1)!);
  for (const [key, value] of Object.entries(delta)) {
    add(ledger.inventoryDeltaSinceGoal, key, value);
    if (inventory[key]) add(ledger.inventory, key, inventory[key]);
  }
  for (const [key, value] of Object.entries(crafted)) add(ledger.crafted, key, value);
  for (const [key, value] of Object.entries(inventory)) add(ledger.inventory, key, value);
  for (const d of deliveries.slice(-3, -1).reverse()) append(ledger.recentUnconfirmedDeliveries, d);
  for (const c of (input.containers ?? []).slice(-2)) {
    append(ledger.containers, { position: positionOf(c.position), items: counts(c.items ?? c.slots) });
  }
  // Freeze only owned projections: callers retain their snapshots and receipts.
  for (const value of [ledger.position, ledger.inventory, ledger.inventoryDeltaSinceGoal, ledger.activeAction,
    ledger.activeAction.activeTarget?.position, ledger.activeAction.activeTarget, ledger.lastActionOutcome, ledger.crafted, ...ledger.recentUnconfirmedDeliveries, ledger.recentUnconfirmedDeliveries,
    ...ledger.containers.flatMap(c => [c, c.position, c.items]), ledger.containers]) {
    if (value) Object.freeze(value);
  }
  return Object.freeze(ledger);
}

export interface SpeechContext {
  /** Process narration cannot certify goal completion or rely on old inventory. */
  narration?: boolean;
  player?: string;
  item?: string;
  tagRegistry?: TagRegistry;
  itemAliases?: Record<string, string>;
  confirmedBlocks?: readonly string[];
  playerPickupConfirmed?: boolean;
}
export type SpeechViolation = {
  kind: 'false_completion' | 'false_follow' | 'false_placement' | 'false_inventory' | 'false_craft' | 'false_delivery';
  detail: string;
};
export type SpeechCheck = { ok: true } | { ok: false; violations: SpeechViolation[]; correctionHint: string };

const aliases: Record<string, string> = {
  工作台: 'crafting_table', 箱子: 'chest', 熔炉: 'furnace', 火把: 'torch', 木镐: 'wooden_pickaxe',
  石镐: 'stone_pickaxe', 铁镐: 'iron_pickaxe', 钻石镐: 'diamond_pickaxe', 木斧: 'wooden_axe',
  石斧: 'stone_axe', 铁斧: 'iron_axe', 木剑: 'wooden_sword', 石剑: 'stone_sword', 铁剑: 'iron_sword',
  木锹: 'wooden_shovel', 木铲: 'wooden_shovel', 木棍: 'stick', 木棒: 'stick', 面包: 'bread',
  烤鸡: 'cooked_chicken', 熟鸡肉: 'cooked_chicken', 生鸡肉: 'chicken', 鸡肉: 'chicken',
  牛排: 'cooked_beef', 熟牛肉: 'cooked_beef', 生牛肉: 'beef', 熟猪排: 'cooked_porkchop',
  熟羊肉: 'cooked_mutton', 烤土豆: 'baked_potato', 熟鲑鱼: 'cooked_salmon', 熟鳕鱼: 'cooked_cod',
  橡木木板: 'oak_planks', 云杉木板: 'spruce_planks', 白桦木板: 'birch_planks', 丛林木板: 'jungle_planks',
  金合欢木板: 'acacia_planks', 金合欢原木: 'acacia_log',
  橡木原木: 'oak_log', 云杉原木: 'spruce_log', 白桦原木: 'birch_log', 圆石: 'cobblestone',
  石头: 'cobblestone', 泥土: 'dirt', 铁锭: 'iron_ingot', 煤炭: 'coal', 木炭: 'charcoal',
  木板: '_planks', 原木: '_log', 木头: '_log', 木门: '_door', 床: '_bed',
};
function mentionedItem(clause: string, context: SpeechContext) {
  const names = { ...aliases, ...context.itemAliases };
  const label = Object.keys(names).sort((a,b) => b.length - a.length).find(key => clause.includes(key));
  if (label) return names[label];
  const item = clause.replace(context.player ?? '', '').match(/(?:minecraft:)?((?:[a-z][a-z0-9_.-]*:)?[a-z][a-z0-9_]+)/)?.[1];
  return context.item ?? item;
}
function mentionedCraftTarget(clause: string, match: RegExpExecArray, context: SpeechContext) {
  const after = clause.slice(match.index + match[0].length);
  const afterItem = mentionedItem(after, { ...context, item: undefined });
  if (afterItem) return afterItem;
  const beforeAndMatch = clause.slice(0, match.index + match[0].length)
    .replace(/(?:用|在|借助|通过|利用)[^，,。；;！!\n]{0,12}(?:工作台|熔炉|高炉|烟熏炉|切石机|箱子)/g, '');
  return mentionedItem(beforeAndMatch, context);
}
function hasItemEvidence(item: string, inventory: Counts, delta: Counts, crafted: Counts): boolean {
  if (item.startsWith('_')) {
    const match = (map: Counts) => Object.entries(map).some(([k, v]) => k.endsWith(item) && v > 0);
    return match(inventory) || match(delta) || match(crafted);
  }
  return (inventory[item] ?? 0) > 0 || (delta[item] ?? 0) > 0 || (crafted[item] ?? 0) > 0;
}

export function verifySpeechAgainstFacts(text: string, ledger: FactLedger, context: SpeechContext = {}): SpeechCheck {
  const facts = fullEvidence.get(ledger);
  const registry = context.tagRegistry ?? facts?.tagRegistry ?? DEFAULT_TAG_REGISTRY;
  context = { ...context, itemAliases: { ...registry.itemAliases(), ...context.itemAliases } };
  const inventory = facts?.inventory ?? ledger.inventory;
  const delta = facts?.delta ?? ledger.inventoryDeltaSinceGoal;
  const crafted = facts?.crafted ?? ledger.crafted;
  const smelted = facts?.smelted ?? {};
  const deposited = facts?.deposited ?? {};
  const deliveries = facts?.deliveries ?? ledger.recentUnconfirmedDeliveries;
  const confirmedDeliveries = facts?.confirmedDeliveries ?? [];
  // Unified production & transfer evidence: items smelted, delivered, or deposited during the
  // goal prove the bot produced/obtained them even after they leave the bot's inventory.
  const produced: Counts = { ...crafted };
  for (const map of [smelted, deposited]) {
    for (const [k, v] of Object.entries(map)) produced[k] = (produced[k] ?? 0) + v;
  }
  for (const d of [...deliveries, ...confirmedDeliveries]) {
    produced[d.item] = (produced[d.item] ?? 0) + d.count;
  }
  const last = ledger.lastActionOutcome;
  const hasAnyCraftOrSuccess = Object.values(produced).some(v => v > 0)
    || Object.values(delta).some(v => v > 0)
    || last?.status === 'ok';
  const violations: SpeechViolation[] = [];
  function flag(kind: SpeechViolation['kind'], detail: string) {
    if (!violations.some(v => v.kind === kind)) violations.push({ kind, detail });
  }
  for (const sentence of text.split(/[。；;！!\n]/)) {
    const futureSentence = /(?:接下来|马上|这就|待会|稍后|随后|准备|打算|要去|再去|先去|现在去|计划已|先做.{0,12}再)/.test(sentence);
    for (const clause of sentence.split(/[，,]/)) {
    const futureClause = futureSentence || /(?:之后|然后|我会|我将|会亲手|会尽快|最后再?|(?:做|烤|煮|烧|造|弄|挖|砍|切|完)好(?:之)?后|等.{0,8}好(?:之)?后)/.test(clause);
    const item = mentionedItem(clause, context);
    if (context.narration && !/(?:没|未|还差|无法|不能|不确定).{0,10}(?:完成|完工|好|交|放|跟|做|挖|砍|合成|送)/.test(clause)) {
      // A successful sub-step or unrelated inventory is never a completion receipt.
      if (/(?:已(?:经)?|都|全|任务|活儿?).{0,8}(?:完成|搞定|完工|办妥|干完)|(?:完成|搞定|完工|办妥|干完|做好|做完|弄好|砍完|挖完|建好|盖好|砍好|挖好|做成|造好|收集完)(?:了|啦|咯|$)/.test(clause)) {
        flag('false_completion', '过程发言不能代替目标验收');
      }
      if (/(?:放置|放|摆|建|盖|搭)(?:好|完|成|下|了|成功)|已(?:经)?.{0,12}(?:放在|放置|放了|建成)/.test(clause)
        && !(last?.status === 'ok' && /place|build/.test(last.operation ?? '') && (!item || last.item === item))) {
        flag('false_placement', '缺少本次放置成功回执');
      }
      const narrationCraft = /(?:制作|合成|做|烤|烧|煮)(?:好|完|出|熟|成功|了)|已(?:经)?.{0,12}(?:制作|合成|做了|烤好|烧好|煮好)/.exec(clause);
      if (narrationCraft
        && !futureSentence
        && !/(?:做好|做完|烤好|烧好|煮好|合成|制作|完成)(?:之)?后/.test(clause)) {
        const craftItem = mentionedCraftTarget(clause, narrationCraft, context);
        if (!(craftItem ? hasItemEvidence(craftItem, {}, {}, produced) : Object.values(produced).some(n => n > 0))) {
          flag('false_craft', '缺少本次制作或烧炼回执');
        }
      }
      if (!futureClause
        && /(?:已(?:经)?|都).{0,12}(?:交付|交给|送给|送达|递给)|(?:交付|交给|送给|递给)(?:了|成功|完成)|(?:交给|递给|送给|给|交到)您(?:手里|手上|了|啦)|您(?:已(?:经)?|刚刚)?(?:收到|拿到|捡到)(?:了|啦)/.test(clause)
        && !confirmedDeliveries.some(d => d.player === context.player && (!item || d.item === item))) {
        flag('false_delivery', '没有对方已拾取的证据');
      }
      if (/(?:在|正|一直|已|还).{0,3}(?:跟着|跟随|跟上|随行)/.test(clause) && !ledger.activeAction.isFollowing) {
        flag('false_follow', '当前没有运行中的跟随动作');
      }
    }
    if (/[？?]|[吗嘛]$|^(?:如果|要是|等我|等你|等到|请|能否|准备|我准备|我要|我会|我打算)/.test(clause)) continue;
    const denied = /(?:没[有能]?|未|无法|不能|不确定|不在|不是|不保证|不代表|不等于|不知道).{0,10}(?:跟|放|搭|建|做|合成|制作|交|收|拿|捡)/.test(clause);
    if (denied) continue;
    if (item?.includes(':') && !/(?:没有|没带|并无|不持有)/.test(clause) && /(?:我(?:身上|手里|背包里?)?|背包里?|身上)(?:现在|还|已经)?(?:有|带着|拿着|持有)/.test(clause)) {
      for (const part of clause.split(/[、和及]/)) {
        const target = mentionedItem(part, context);
        if (!target?.includes(':')) continue;
        const amount = Number(part.match(/(?:×|有|带着|拿着|^)\s*(\d+)/)?.[1] ?? 1);
        if ((inventory[target] ?? 0) < amount) flag('false_inventory', '当前背包不能证明持有该物品或数量');
      }
    }
    if (/(?:正在|一直|还在|正|已经在)(?:紧紧|紧)?跟(?:着|随|紧)/.test(clause)
      && (!ledger.activeAction.running || !ledger.activeAction.isFollowing)) {
      flag('false_follow', '当前没有运行中的跟随动作');
    }
    if (/(?:放置|放|摆|搭建|建造|盖|建|搭)(?:好|完|成|下|置完成)了?|已(?:经)?.{0,10}(?:放置|放在|放了|建成|盖了)|(?:房子|小屋|木屋|屋子|庇护所|墙|桥|塔|蓝图|建筑).{0,4}造好/.test(clause)
      && last?.status === 'failed' && (/place|build/.test(last.operation ?? '') || /PLACEMENT|BLOCK_UNCHANGED/.test(last.errorCode ?? ''))) {
      const target = item ?? (last.operation === 'build_blueprint' ? undefined : last.item);
      if (!target || (!(delta[target] < 0) && !context.confirmedBlocks?.includes(target))) {
        flag('false_placement', '最近施工失败，缺少对应方块确认或背包减少证据');
      }
    }
    const craftMatch = /(?:做|制作|合成|造|煮|切|烤|烧)(?:好|完|出|熟|成功)了?|已(?:经)?.{0,10}(?:合成了?|制作了?|做好|做了|烤好了?|烧好了?|煮好了?)/.exec(clause);
    if (craftMatch
      && !futureClause
      && !/建造|打造计划|准备|打算|马上|待会|做完后|做好后|烤好后|烧好后|煮好后|(?:房子|小屋|木屋|屋子|庇护所|墙|桥|塔|蓝图|建筑).{0,4}造好/.test(clause)) {
      const craftItem = mentionedCraftTarget(clause, craftMatch, context);
      const products = clause.slice(craftMatch.index + craftMatch[0].length).split(/[、和及]/)
        .map(label => mentionedItem(label, { ...context, item: undefined })).filter(i => i?.includes(':'));
      if (products.some(id => id && !hasItemEvidence(id, inventory, delta, produced))
        || (craftItem ? !hasItemEvidence(craftItem, inventory, delta, produced) : !hasAnyCraftOrSuccess)) {
        flag('false_craft', '背包与制作/烧炼回执都不能证明已做好该物品');
      }
    }
    if (!futureClause
      && /(?:交|递|送|给)到(?:了)?(?:[你您]|先生|主人)(?:的)?手(?:里|上|中)|(?:[你您]|先生|主人)(?:已(?:经)?|都|刚刚)?(?:收到|拿到|捡到|拾取)(?:了|啦)?|(?:已(?:经)?|刚刚)?(?:交付给|交给|递给|送给)[你您](?:了|啦)?|(?:已(?:经)?|把.{1,10}|都)?给[你您](?:了|啦)/.test(clause)
      && !/(?:丢|扔|放)(?:给|到|在|向)[你您]|(?:脚边|地上|面前)|给[你您]看|给[你您]讲|给[你您]说|给[你您]问|给[你您]报/.test(clause)
      && !context.playerPickupConfirmed) {
      const matchesDelivery = (d: { player: string; item: string }) => (!context.player || d.player === context.player)
        && (!item || d.item === item || (item.startsWith('_') && d.item.endsWith(item)));
      if (deliveries.some(matchesDelivery)) {
        flag('false_delivery', '只能确认已丢出，不能确认对方已拾取');
      } else if (!confirmedDeliveries.some(matchesDelivery)) {
        flag('false_delivery', '没有交付或对方已拾取的证据');
      }
    }
    }
  }
  return violations.length ? { ok: false, violations, correctionHint: violations.map(v => v.detail).join('。') } : { ok: true };
}
