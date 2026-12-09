/**
 * 回忆对读（Echo Duet）内容生成器 —— 确定性、无外部资源。
 *
 * 题目场景：两位亲友（林晓=甲、林宁=乙）对同一张照片的年份有不同说法；
 * 主人同意收件人把两方「原话」并列阅读。文字严格按照
 *   照片 photoId × 说话人 speakerId × 版次 edition
 * 保存，配对只使用稳定的 pairId（第 1..30 对），绝不按姓名/标题文本匹配。
 *
 * 规模夹具：
 *  - 全部照片 800 张（ep0001..ep0800，确定性生成的同源 PNG）；
 *  - 争议照片 ep0001：两方各 30 段长短不同的说明（共 60 条版次 1 原话）；
 *  - 第 15 对（中段锚点）林晓名下另有 1 条「补交更正」版次 2，
 *    初始未送达（delivered=false），由场景/API 在切换期间送达，
 *    且只新增林晓这一方的证据，不改动林宁的任何段落。
 */
import crypto from 'node:crypto';
import { encodePng } from './content';

export const ECHO_FEATURE_ID = 'echo-memory-duet';
export const ECHO_PHOTO_COUNT = 800;
export const DISPUTE_PHOTO_ID = 'ep0001';
export const PAIR_COUNT = 30;
/** 收件人读到中段时的锚点对（30 对中的正中第 15 对）。 */
export const ANCHOR_PAIR_ORD = 15;
/** 前端窄屏断点（CSS 与验证剧本共用同一数值）。 */
export const NARROW_BREAKPOINT_PX = 900;
/** 题目闸门：布局切换后 400ms 内可继续定位；回到原段首行偏移 ≤ 12 CSS px。 */
export const RELOCATE_DEADLINE_MS = 400;
export const FIRST_LINE_OFFSET_TOLERANCE_PX = 12;

export const SPEAKER_A_ID = 'spk-linxiao';
export const SPEAKER_B_ID = 'spk-linning';
export const CORRECTION_UID = 'es-a-15-v2';
/** 中段被展开的长说明：林晓第 15 对版次 1。 */
export const LONG_EXPAND_UID = 'es-a-15-v1';

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export interface EchoPhotoDef {
  id: string;
  seq: number;
  title: string;
  year: number | null;
  scene: string;
  motif: number;
  dispute: boolean;
  seed: number;
  paletteIndex: number;
}

export interface EchoSpeakerDef {
  id: string;
  name: string;
  displayName: string;
  accountUsername: 'jia' | 'yi';
  side: 'A' | 'B';
  claimYear: string;
  color: string;
  softColor: string;
  sortOrder: number;
}

export type EchoStatementKind = 'original' | 'correction';

export interface EchoStatementDef {
  uid: string;
  photoId: string;
  pairId: string;
  pairOrd: number;
  speakerId: string;
  edition: number;
  revisesUid: string | null;
  kind: EchoStatementKind;
  /** 两对共享的主题标题（同名陷阱：配对不得依赖标题文本）。 */
  title: string;
  body: string;
  charCount: number;
  expandable: boolean;
  /** 种子写入时是否已送达；更正为 false，由送达接口置真。 */
  initialDelivered: boolean;
}

export interface EchoPairDef {
  pairId: string;
  ord: number;
  topic: string;
}

export interface EchoDataset {
  photos: EchoPhotoDef[];
  speakers: EchoSpeakerDef[];
  pairs: EchoPairDef[];
  statements: EchoStatementDef[];
  correction: EchoStatementDef;
}

/* ------------------------------------------------------------------ */
/* 确定性随机                                                          */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(text: string): number {
  return crypto.createHash('sha256').update(text).digest().readUInt32BE(0);
}

/* ------------------------------------------------------------------ */
/* 说话人（稳定 ID；姓名仅用于展示，永不作为配对键）                     */
/* ------------------------------------------------------------------ */

export const ECHO_SPEAKERS: EchoSpeakerDef[] = [
  {
    id: SPEAKER_A_ID,
    name: '林晓',
    displayName: '林晓（甲）',
    accountUsername: 'jia',
    side: 'A',
    claimYear: '初版说法：1996 年春节',
    color: '#2f6b5e',
    softColor: '#e3efea',
    sortOrder: 0,
  },
  {
    id: SPEAKER_B_ID,
    name: '林宁',
    displayName: '林宁（乙）',
    accountUsername: 'yi',
    side: 'B',
    claimYear: '坚持说法：1998 年春节',
    color: '#8c3b32',
    softColor: '#f7e7e3',
    sortOrder: 1,
  },
];

/* ------------------------------------------------------------------ */
/* 30 个对读主题（两方同题；每对各有独立稳定 pairId）                    */
/* ------------------------------------------------------------------ */

interface PairTopic {
  topic: string;
  leadA: string;
  leadB: string;
}

const PAIR_TOPICS: PairTopic[] = [
  {
    topic: '快门是谁按的',
    leadA: '我一直记得那张全家福是村口照相馆的师傅按的快门，不是家里人自拍。',
    leadB: '不对，那天照相馆师傅没来老宅，快门是我大伯架好三脚架、跑回来按的。',
  },
  {
    topic: '老宅门口的台阶',
    leadA: '老宅门口那三级青石板台阶被踩得中间凹下去，我们排队照相时就站在台阶上下。',
    leadB: '台阶是两级不是三级，我小时候总在第二级上磕膝盖，照相那天我还特意站在最平的那块。',
  },
  {
    topic: '门框上的春联',
    leadA: '门框上的春联是我父亲亲笔写的，红纸黑字，下联末尾有他习惯性的落款。',
    leadB: '春联是集市上买的印刷体，金边红字，我记得最清楚的是横批上的“出入平安”。',
  },
  {
    topic: '院里的那棵枣树',
    leadA: '院子西墙那棵枣树那年还没这么粗，枝桠刚好伸到照相背景里，能看见挂着的几个干枣。',
    leadB: '枣树在照片左边只露出半截树干，树上的枣早就打完了，枝子光秃秃的，是我后来指给周阿姨看的。',
  },
  {
    topic: '拍照那天的天气',
    leadA: '拍照那天是个干冷的晴天，太阳很好，所有人脸上都有光，呼出来的气是白的。',
    leadB: '那天上午飘了小碎雪，地上薄薄一层白，照相前大人还扫了半天门口的雪。',
  },
  {
    topic: '母亲的藏青棉袄',
    leadA: '我母亲穿着那件藏青底、盘扣的棉袄，领口露出一截红毛衣，头发在脑后挽成髻。',
    leadB: '妈妈那天穿的是枣红色罩衣，外面套着藏青棉袄，因为她在厨房忙了一上午，袖口还挽着。',
  },
  {
    topic: '父亲的中山装与钢笔',
    leadA: '我父亲穿一身深灰中山装，左上口袋插着一支黑色钢笔，照相时他特意把钢笔扶正。',
    leadB: '爸爸穿的是旧军绿色中山装，口袋里插的是圆珠笔，钢笔他平时只在写家书时才用。',
  },
  {
    topic: '林晓的红围巾',
    leadA: '我那天围着一条大红围巾，是奶奶刚给我织好的，毛线有点扎脖子，我一直想摘。',
    leadB: '我姐那条红围巾在照片里特别显眼，她站在后排，围巾垂下来很长一截，我记得她中途还绕了两圈。',
  },
  {
    topic: '林宁的新球鞋',
    leadA: '我弟弟那天穿了双崭新的白球鞋，走路都踮着脚，生怕踩脏，照相时把脚并得笔直。',
    leadB: '那双白球鞋是我过年的新鞋，鞋尖有朵蓝花，拍照那天第一次上脚，照片里我的鞋最白。',
  },
  {
    topic: '站在最前面的奶奶',
    leadA: '奶奶坐在最前面正中的太师椅上，穿着黑缎子棉袄，手里攥着一块绣了字的手帕。',
    leadB: '奶奶是站着的，她不肯坐，说全家福要都站着才齐整，她站在第一排中间，扶着我的肩膀。',
  },
  {
    topic: '厨房里的年夜饭',
    leadA: '照完相我们才吃年夜饭，厨房里蒸笼叠得老高，蒸汽把窗玻璃都蒙上了白雾。',
    leadB: '年夜饭在照相之前就备好了，拍完全家福正好开席，我闻着炖肉的香味照的相，肚子一直叫。',
  },
  {
    topic: '桌上的鱼和饺子',
    leadA: '那年桌上必有一条红烧鱼，奶奶说鱼要留到初一再吃，图“年年有余”；饺子里包了硬币。',
    leadB: '饺子是白菜猪肉馅，我吃到过一枚五分硬币，硌了牙，奶奶说吃到的人来年最有福气。',
  },
  {
    topic: '鞭炮与灯笼',
    leadA: '门口挂着两盏红灯笼，鞭炮是在照相之后才放的，硝烟味混着腊八粥的甜香。',
    leadB: '灯笼是前一天就挂好的，照相时隔壁正好放鞭炮，我吓得一缩脖子，照片里表情有点怪。',
  },
  {
    topic: '拜年的压岁钱',
    leadA: '拜年时奶奶给我的压岁钱是崭新的十元钞票，用红纸包着，我夹在语文书里存了很久。',
    leadB: '我的压岁钱是两块钱的新票子，奶奶说小孩不给多，我当天就拿去供销社买了鞭炮和糖。',
  },
  {
    topic: '照片背面的年份',
    leadA: '这张照片的年份我一直记成一九九六年，背面还有母亲铅笔写的小字，这是我最硬的凭据。',
    leadB: '年份我坚持是一九九八年，那年我刚掉门牙、那年春晚唱《相约一九九八》，这些都和照片对得上。',
  },
  {
    topic: '墙上的日历',
    leadA: '堂屋墙上那本撕历停在二月，红色的“春节”两个字我记得很清楚，具体年份我当时没留意。',
    leadB: '照相时我盯着墙上的日历看，封皮印着一只老虎，那是戊寅年，也就是一九九八年。',
  },
  {
    topic: '那年的春晚',
    leadA: '那年春晚我印象最深的是赵本山的小品，全家人边看边笑，照片里每个人的笑意都和那个晚上有关。',
    leadB: '一九九八年春晚王菲和那英唱《相约一九九八》，我妈还跟着哼，这首歌一响我就想起这张照片。',
  },
  {
    topic: '村口的照相馆',
    leadA: '村口照相馆的橱窗里摆着几张样板全家福，背景是画出来的亭台，我们这张用的是实景不是背景布。',
    leadB: '照相馆姓王，王师傅有台带三脚架的老相机，闪光是“嘭”的一下冒白烟，我们就在他铺子门口拍的。',
  },
  {
    topic: '冲洗照片的铺子',
    leadA: '照片是送到镇上供销社旁边的冲洗铺洗的，取件单上写着“全家福一张、加洗两张”。',
    leadB: '底片是王师傅自己拿回县里冲洗的，三天后我们去取，他还多送了一张小尺寸的给奶奶。',
  },
  {
    topic: '夹照片的相册',
    leadA: '照片后来夹在母亲那本黑绒面相册的第三页，旁边压着我和弟弟的奖状。',
    leadB: '相册是红塑料皮的，封面印着“影集”两个金字，这张照片在第一页，因为是那年最齐的全家福。',
  },
  {
    topic: '搬家时的失散',
    leadA: '后来搬家，相册在纸箱里受潮过一次，有几张照片粘在了一起，这张因为夹了油纸才完好。',
    leadB: '搬家时乱，红相册一度找不到，我急得哭了，半个月后在衣柜最底层的棉被里翻了出来。',
  },
  {
    topic: '谁先发现年份不对',
    leadA: '是周阿姨这次整理纪念盒时先问“这到底是哪一年”，我才重新去翻旧物核对。',
    leadB: '其实前年家庭群里就为年份争过一次，我姐说是九六，我说是九八，谁也没说服谁。',
  },
  {
    topic: '与舅舅家合影的对照',
    leadA: '舅舅家也有一张同年的合影，表弟那年刚上小学，按年龄推，我们这张应该在一九九六年前后。',
    leadB: '舅舅家那张合影背面写着一九九八年，两张照片里表哥穿的是同一件夹克，明显是同一个春节。',
  },
  {
    topic: '户口本上的年份',
    leadA: '我后来查过户口本，我弟弟的出生日期是一九九一年，若照片里他七岁，那拍照就是一九九八年——这一点我反而对自己的记忆起疑。',
    leadB: '户口本上我是一九九一年冬天出生，一九九八年春节我刚满六岁多、虚岁七岁，正好对得上照片里的个头。',
  },
  {
    topic: '一封落款的信',
    leadA: '旧木箱里有一封父亲写给舅舅的信，信末日期我记得是丙子年正月，也许能和照片互相印证。',
    leadB: '舅舅从深圳寄回的信里提到“丁丑年全家福”，那封信的邮戳我见过，是一九九七年二月。',
  },
  {
    topic: '老邻居的回忆',
    leadA: '隔壁王奶奶那年还健在，她常说“林家拍全家福那年枣树结了好多枣”，可她记不清年份。',
    leadB: '老邻居陈叔说，拍照第二年他家才买的电视，而我们拍照那天已经在聊春晚节目了，时间线对得上九八。',
  },
  {
    topic: '家谱里的记载',
    leadA: '家谱重修是在一九九六年，里面记了“丙子春节合全家影于老宅”，我一直拿这条当证据。',
    leadB: '家谱是一九九九年重修的，修谱时补记了“戊寅正月初二全家福”，执笔的是我大伯。',
  },
  {
    topic: '重拍一张的提议',
    leadA: '我提议等明年春节一家人再回老宅重拍一张，和旧照片并排放在一起，年份之争就让两张照片自己说话。',
    leadB: '我赞成重拍，但建议把旧照片背面的字先拍下来放大，让收件人照着原件核对，别只听我们各自的说法。',
  },
  {
    topic: '我们各自记得的春节',
    leadA: '我记得的那个春节有新作文、有红围巾、有父亲的春联；这些记忆都是真的，只是年份也许被我安错了格子。',
    leadB: '我记得的那个春节有掉牙、有白球鞋、有《相约一九九八》；这些细节也都是真的，我愿意把原话原样交出来对读。',
  },
  {
    topic: '把两种说法都留下',
    leadA: '主人说不用急着判谁对谁错，把两方原话按版次保存好，让收件人并列着读，这正是纪念盒该有的样子。',
    leadB: '我同意。更正归更正，原话归原话，谁的证据新增了就挂在谁名下，不要把两边的段落弄混。',
  },
];

/* ------------------------------------------------------------------ */
/* 长短配置：每方 30 段长度刻意错落（0 短 / 1 中 / 2 长 / 3 很长）      */
/* 第 15 对使用手工撰写的核心原话（含被展开的长说明与更正）。           */
/* ------------------------------------------------------------------ */

const TIERS_A: number[] = [1, 0, 2, 1, 0, 3, 1, 2, 0, 1, 2, 0, 1, 3, 4, 2, 1, 0, 2, 1, 0, 2, 1, 3, 0, 1, 2, 0, 2, 1];
const TIERS_B: number[] = [0, 2, 1, 0, 3, 1, 2, 0, 1, 2, 1, 3, 0, 2, 4, 1, 2, 3, 0, 1, 2, 0, 3, 1, 2, 0, 1, 2, 3, 1];

const FRAGMENTS: string[] = [
  '那天早上我被鞭炮声叫醒，窗纸上透着红光，厨房里已经有动静。',
  '母亲早早就把房子收拾过，桌椅擦得发亮，连门环都铜光闪闪。',
  '奶奶说照相是大事，每个人都要穿最齐整的衣服，头发也要沾水梳平。',
  '父亲平时话少，那天却一直在安排站位，谁站前排、谁站后排，说了好几遍。',
  '我站在人群里，闻得到新衣服上樟脑和肥皂混在一起的味道。',
  '闪光灯亮起来的一瞬间，我眼前白了好一会儿，之后看什么都带着小点。',
  '照相师傅喊“往我这里看”，大家不自觉地都屏住了气。',
  '拍完之后有人说没睁眼睛，要求再拍一张，师傅笑着又按了一次。',
  '那张照片里每个人的衣服颜色都很正，洗出来之后母亲反复看了好几天。',
  '我记得当时院子里站不下，后排的人只好站到台阶和凳子上。',
  '风把门口的红纸吹得哗啦响，有人伸手去扶，被师傅喊住说别动。',
  '照相机的皮腔黑乎乎的，镜头上有块反光，像一只竖着的眼睛。',
  '那天的阳光从东边斜过来，在墙上投出屋檐的影子，刚好落在人群脚边。',
  '有个小孩中途要上厕所，被大人一把拽住，说等拍完再去。',
  '奶奶的小手帕一直攥在手里，照相时她把它叠得方方正正放在膝上。',
  '照片洗出来是黑白的，后来才有人用彩色铅笔慢慢上色，嘴唇和春联是红的。',
  '我把照片带到学校给同学看，他们指着后排的我笑，说我像个小大人。',
  '那阵子村里只要哪家拍了全家福，相片都会在亲戚间传看很久。',
  '底片袋上写着名字和日期，字是照相馆师傅的毛笔字，工工整整。',
  '我们家那时候还没有相册，照片先是夹在镜框后面，后来才收进册子。',
  '我后来每次搬家都先把这张照片用布包好，生怕折了角。',
  '照片边缘有一圈白边，右下角有照相馆的红色小印章。',
  '看照片的时候我总忍不住数人头，数来数去都是十七口，一个不多一个不少。',
  '那年的冬天特别冷，可照相时没有人喊冷，大家都忙着把最好的样子留给镜头。',
  '大人们说，照片是给以后的人看的，所以今天的神情要记住。',
  '我现在还能想起快门声之后那一阵松一口气的笑声。',
  '院子里的鸡被闪光灯惊得扑棱棱飞，碎屑一样的鸡毛在光里飘。',
  '堂屋桌上摆着瓜子、花生和一盘冻梨，是专为拍照后招待亲戚准备的。',
  '我姐那天特意把辫子重新编过，辫梢系了红头绳。',
  '我弟弟紧张得顺拐，站队时被父亲轻轻掰了一下肩膀。',
  '照片里最边上的舅舅当时还没结婚，笑得最开心。',
  '母亲说，等以后我们都长大了，再看这张照片会想家。',
  '如今老宅还在，台阶还在，只是拍照的人里少了两位。',
  '每次读到这些旧事，我都觉得年份之争背后是同一种舍不得。',
  '文字也许会记错，但写下来本身就是把那一刻再留住一次。',
  '我愿意把当时的原话原样交出，包括后来被自己更正的部分。',
];

function composeBody(side: 'A' | 'B', ord: number, lead: string, tier: number): string {
  const rng = mulberry32(hashSeed(`echo-body:${side}:${ord}`));
  const paraCount = tier === 0 ? 1 : tier === 1 ? 2 : tier === 2 ? 3 : 5;
  const sentencesPerPara = tier === 0 ? 1 : tier === 1 ? 2 : tier === 2 ? 3 : 3 + Math.floor(rng() * 2);
  const pool = [...FRAGMENTS];
  // 确定性洗牌
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const paragraphs: string[] = [];
  let cursor = 0;
  for (let p = 0; p < paraCount; p += 1) {
    const parts: string[] = [];
    if (p === 0) parts.push(lead);
    const n = p === 0 ? Math.max(1, sentencesPerPara - 1) : sentencesPerPara;
    for (let k = 0; k < n && cursor < pool.length; k += 1) {
      parts.push(pool[cursor]);
      cursor += 1;
    }
    paragraphs.push(parts.join(''));
  }
  return paragraphs.join('\n\n');
}

/* ------------------------------------------------------------------ */
/* 第 15 对核心原话（手工撰写，保证中段长说明与年份争议可核对）          */
/* ------------------------------------------------------------------ */

const A15_BODY_V1 = [
  '这张照片的年份，我一直记成一九九六年，丙子年，那年春节是二月十九。',
  '那年我刚上小学四年级。放寒假前语文老师布置了一篇《过年》作文，我把拍全家福的经过写了进去，还写了门口的春联和奶奶的椅子；作文本发下来时老师批了“观察细致，有真情”，那个本子我后来在旧木箱最底下翻到过，扉页上还有我自己写的“四年级上学期”。',
  '拍照是大年初二，按老规矩全家回老宅给奶奶拜年。门框上的春联是我父亲亲笔写的，红纸是赶集时买的，墨是前一年剩下的松烟墨。我亲眼看着他裁纸、研墨，写完上联写下联，落款处他习惯写“丙子新正”四个字——那四个字我认得，因为“丙”字他写得特别大。',
  '照片洗出来以后，母亲在背面用铅笔写了一行小字：“一九九六年春节，老宅门前，全家十七口。”铅笔是那种带橡皮头的中华牌，她写得很重，有几个字把纸都划出了印子。小时候我喜欢把照片举到灯下看背面，这行字我看过不下二十次。',
  '还有一件事支持我的记忆：那年开春我戴着红领巾第一次上台领奖，奖的就是那篇《过年》作文。时间线在我心里是连着的：九六年春节拍照，寒假作文，开春领奖。所以当林宁说照片是九八年的，我第一反应是他把自己掉牙那年的事安到了这张照片上。',
].join('\n\n');

const B15_BODY_V1 = [
  '我姐林晓说是一九九六年，我不同意。这张照片我记得是一九九八年拍的，戊寅年，大年初二，公历一月二十九号。',
  '那年我七岁，冬天换牙，正好掉了上门牙。拍照前摄影师喊“笑一个”，我一咧嘴就漏风，全家都笑了；你现在看照片第一排中间那个抿着嘴、表情有点别扭的小孩就是我——我不是不想笑，是怕露出豁牙。这个细节除了我自己，只有给我缝围巾的奶奶知道。',
  '那年春节的电视里反复放王菲和那英的《相约一九九八》，“来吧来吧，相约九八”，大人们在灶屋包饺子的时候哼，我和表姐在院子里唱，词还记不全，只会唱“相约九八”那一句。照片门框上挂的红灯笼下面，贴着我用红纸剪的两个字“戊寅”，是爷爷握着我的手剪的，剪得歪歪扭扭。',
  '还有那双白球鞋。年前赶集，我妈咬牙给我买了双白球鞋，鞋尖上绣了一小朵蓝花，我平时舍不得穿，拍照那天才第一次上脚。照片里我站在第一排，鞋尖朝着镜头，那双鞋比任何人的鞋都白。九八年开春我就穿着它上学，鞋底波浪纹磨平的顺序我都记得。',
  '所以我这三十段话，从台阶、春联到日历、春晚，都是围着一九九八年这个锚点写的。我不敢说自己全对，但我愿意把每一段原话原样摆出来，和我姐的说法并排给收件人看。',
].join('\n\n');

const A15_CORRECTION_BODY_V2 = [
  '【补交更正 · 版次 2 · 说话人：林晓】收件人读到这里时，我必须把刚核对到的新证据补上。我不撤版次 1 的原话——当时我确实那样记、那样说；但我重新翻过旧木箱之后，要更正自己在第 15 对里的年份判断。',
  '第一处更正：我把四年级那篇《过年》作文的年份记串了。本子扉页上母亲替我写的是“一九九七年寒假”，作文里写的春联、全家福，对应的正是丁丑年春节，不是丙子年。我把“四年级”和“一九九六”在脑子里错误地绑在了一起。',
  '第二处、也是更硬的证据：照片背面那行铅笔字，我用放大镜又看了一遍。开头写的不是“一九九六”，而是“丁丑年正月初二”——丁丑就是一九九七年，正月初二对应公历二月八号。铅笔字确实是母亲的笔迹，重笔和划破纸的习惯都对得上。',
  '同一只木箱里还有一封舅舅从深圳寄来的信，信封邮戳清晰可辨：1997 年 2 月 10 日。信里写道：“听说丁丑年春节全家在老宅拍了全家福，可惜我没赶上，下回一定补上。”这封信和背面的字互相印证。',
  '因此我把自己的说法更正为：这张争议照片大概率拍摄于一九九七年春节（丁丑年正月初二）。这条更正只作为我林晓名下新增的版次 2 证据保存，不替换、不删除我版次 1 的原话，也不改动林宁的任何段落；最终年份仍请收件人对照两份原话与原件自行判断。',
].join('\n\n');

/* ------------------------------------------------------------------ */
/* 800 张照片元数据                                                    */
/* ------------------------------------------------------------------ */

const PHOTO_SCENES = [
  '老宅门前', '院中的枣树', '灶屋烟火', '村口照相馆', '赶集路上', '上学的小路',
  '堂屋全家福', '年夜饭桌', '红灯笼下', '晒谷场边', '河边码头', '供销社柜台',
  '电影院门口', '春节庙会', '生日蜡烛', '婚礼喜堂', '秋收田里', '搬家卡车',
  '相册扉页', '阳台花盆', '村口石桥', '学校操场', '外婆的摇椅', '井台边',
];

const PHOTO_TITLES_EXTRA = ['清晨', '午后', '雪后', '花开时', '丰收季', '团圆日', '旧时光', '合影', '留影', '纪念'];

function buildPhotos(): EchoPhotoDef[] {
  const photos: EchoPhotoDef[] = [];
  for (let i = 1; i <= ECHO_PHOTO_COUNT; i += 1) {
    const id = `ep${String(i).padStart(4, '0')}`;
    if (i === 1) {
      photos.push({
        id, seq: i,
        title: '老宅门口的全家福（年份争议照片）',
        year: null,
        scene: '年份争议 · 十七口全家福',
        motif: 5,
        dispute: true,
        seed: hashSeed(`echo-dispute:${id}`),
        paletteIndex: 2,
      });
      continue;
    }
    const rng = mulberry32(hashSeed(`echo-photo:${id}`));
    const year = 1985 + Math.floor(rng() * 40); // 1985..2024
    const scene = PHOTO_SCENES[Math.floor(rng() * PHOTO_SCENES.length)];
    const extra = PHOTO_TITLES_EXTRA[Math.floor(rng() * PHOTO_TITLES_EXTRA.length)];
    photos.push({
      id, seq: i,
      title: `${scene} · ${year}年${extra}`,
      year,
      scene,
      motif: Math.floor(rng() * 5),
      dispute: false,
      seed: hashSeed(`echo-photo-seed:${id}`),
      paletteIndex: Math.floor(rng() * 10),
    });
  }
  return photos;
}

function buildPairs(): EchoPairDef[] {
  return PAIR_TOPICS.map((t, i) => ({ pairId: `pair-${String(i + 1).padStart(2, '0')}`, ord: i + 1, topic: t.topic }));
}

function buildStatements(pairs: EchoPairDef[]): { statements: EchoStatementDef[]; correction: EchoStatementDef } {
  const statements: EchoStatementDef[] = [];
  const topicByOrd = new Map(PAIR_TOPICS.map((t, i) => [i + 1, t]));

  for (const pair of pairs) {
    const topic = topicByOrd.get(pair.ord)!;
    const aTier = TIERS_A[pair.ord - 1] ?? 1;
    const bTier = TIERS_B[pair.ord - 1] ?? 1;

    if (pair.ord === ANCHOR_PAIR_ORD) {
      statements.push({
        uid: LONG_EXPAND_UID,
        photoId: DISPUTE_PHOTO_ID,
        pairId: pair.pairId,
        pairOrd: pair.ord,
        speakerId: SPEAKER_A_ID,
        edition: 1,
        revisesUid: null,
        kind: 'original',
        title: topic.topic,
        body: A15_BODY_V1,
        charCount: A15_BODY_V1.length,
        expandable: true,
        initialDelivered: true,
      });
      statements.push({
        uid: `es-b-${String(pair.ord).padStart(2, '0')}-v1`,
        photoId: DISPUTE_PHOTO_ID,
        pairId: pair.pairId,
        pairOrd: pair.ord,
        speakerId: SPEAKER_B_ID,
        edition: 1,
        revisesUid: null,
        kind: 'original',
        title: topic.topic,
        body: B15_BODY_V1,
        charCount: B15_BODY_V1.length,
        expandable: true,
        initialDelivered: true,
      });
    } else {
      const bodyA = composeBody('A', pair.ord, topic.leadA, aTier);
      const bodyB = composeBody('B', pair.ord, topic.leadB, bTier);
      statements.push({
        uid: `es-a-${String(pair.ord).padStart(2, '0')}-v1`,
        photoId: DISPUTE_PHOTO_ID,
        pairId: pair.pairId,
        pairOrd: pair.ord,
        speakerId: SPEAKER_A_ID,
        edition: 1,
        revisesUid: null,
        kind: 'original',
        title: topic.topic,
        body: bodyA,
        charCount: bodyA.length,
        expandable: bodyA.length >= 230,
        initialDelivered: true,
      });
      statements.push({
        uid: `es-b-${String(pair.ord).padStart(2, '0')}-v1`,
        photoId: DISPUTE_PHOTO_ID,
        pairId: pair.pairId,
        pairOrd: pair.ord,
        speakerId: SPEAKER_B_ID,
        edition: 1,
        revisesUid: null,
        kind: 'original',
        title: topic.topic,
        body: bodyB,
        charCount: bodyB.length,
        expandable: bodyB.length >= 230,
        initialDelivered: true,
      });
    }
  }

  const correction: EchoStatementDef = {
    uid: CORRECTION_UID,
    photoId: DISPUTE_PHOTO_ID,
    pairId: `pair-${String(ANCHOR_PAIR_ORD).padStart(2, '0')}`,
    pairOrd: ANCHOR_PAIR_ORD,
    speakerId: SPEAKER_A_ID,
    edition: 2,
    revisesUid: LONG_EXPAND_UID,
    kind: 'correction',
    title: PAIR_TOPICS[ANCHOR_PAIR_ORD - 1].topic,
    body: A15_CORRECTION_BODY_V2,
    charCount: A15_CORRECTION_BODY_V2.length,
    expandable: true,
    initialDelivered: false, // 关键：更正初始未送达，切换期间才到达
  };
  statements.push(correction);
  return { statements, correction };
}

let cachedDataset: EchoDataset | null = null;

export function buildEchoDataset(): EchoDataset {
  if (cachedDataset) return cachedDataset;
  const photos = buildPhotos();
  const pairs = buildPairs();
  const { statements, correction } = buildStatements(pairs);
  cachedDataset = { photos, speakers: ECHO_SPEAKERS, pairs, statements, correction };
  return cachedDataset;
}

/* ------------------------------------------------------------------ */
/* 确定性 PNG 渲染（自包含小画布 + 复用 content.encodePng）             */
/* ------------------------------------------------------------------ */

type RGB = [number, number, number];

class EchoCanvas {
  readonly w: number;
  readonly h: number;
  readonly px: Buffer;
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.px = Buffer.alloc(w * h * 4);
  }
  set(x: number, y: number, c: RGB, a = 255): void {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= this.w || yi >= this.h) return;
    const i = (yi * this.w + xi) * 4;
    if (a >= 255 || this.px[i + 3] === 0) {
      this.px[i] = c[0]; this.px[i + 1] = c[1]; this.px[i + 2] = c[2]; this.px[i + 3] = 255;
    } else {
      const af = a / 255;
      this.px[i] = Math.round(c[0] * af + this.px[i] * (1 - af));
      this.px[i + 1] = Math.round(c[1] * af + this.px[i + 1] * (1 - af));
      this.px[i + 2] = Math.round(c[2] * af + this.px[i + 2] * (1 - af));
      this.px[i + 3] = 255;
    }
  }
  rect(x0: number, y0: number, x1: number, y1: number, c: RGB, a = 255): void {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(this.h, Math.round(y1)); y += 1) {
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(this.w, Math.round(x1)); x += 1) this.set(x, y, c, a);
    }
  }
  vGradient(y0: number, y1: number, top: RGB, bottom: RGB): void {
    for (let y = Math.max(0, y0); y < Math.min(this.h, y1); y += 1) {
      const t = (y - y0) / Math.max(1, y1 - y0);
      this.rect(0, y, this.w, y + 1, [
        Math.round(top[0] + (bottom[0] - top[0]) * t),
        Math.round(top[1] + (bottom[1] - top[1]) * t),
        Math.round(top[2] + (bottom[2] - top[2]) * t),
      ]);
    }
  }
  circle(cx: number, cy: number, rad: number, c: RGB, a = 255): void {
    for (let y = Math.floor(cy - rad); y <= Math.ceil(cy + rad); y += 1) {
      for (let x = Math.floor(cx - rad); x <= Math.ceil(cx + rad); x += 1) {
        if (Math.hypot(x - cx, y - cy) <= rad) this.set(x, y, c, a);
      }
    }
  }
  triangle(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, c: RGB): void {
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(y0, y1, y2)));
    for (let y = minY; y <= maxY; y += 1) {
      const xs: number[] = [];
      const edges: Array<[number, number, number, number]> = [[x0, y0, x1, y1], [x1, y1, x2, y2], [x2, y2, x0, y0]];
      for (const [ax, ay, bx, by] of edges) {
        if ((ay <= y && by > y) || (by <= y && ay > y)) xs.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
      }
      if (xs.length >= 2) {
        xs.sort((p, q) => p - q);
        this.rect(xs[0], y, xs[xs.length - 1] + 1, y + 1, c);
      }
    }
  }
  grain(rng: () => number, amp: number): void {
    for (let i = 0; i < this.px.length; i += 4) {
      const n = Math.round((rng() - 0.5) * 2 * amp);
      this.px[i] = Math.max(0, Math.min(255, this.px[i] + n));
      this.px[i + 1] = Math.max(0, Math.min(255, this.px[i + 1] + n));
      this.px[i + 2] = Math.max(0, Math.min(255, this.px[i + 2] + n));
    }
  }
  toPng(): Buffer {
    return encodePng(this.w, this.h, this.px);
  }
}

const ECHO_PALETTES: Array<{ skyTop: RGB; skyBottom: RGB; accent: RGB; ground: RGB; ink: RGB }> = [
  { skyTop: [255, 214, 170], skyBottom: [255, 158, 128], accent: [255, 236, 170], ground: [122, 168, 92], ink: [92, 64, 52] },
  { skyTop: [198, 230, 255], skyBottom: [126, 184, 232], accent: [255, 244, 200], ground: [96, 150, 110], ink: [60, 72, 96] },
  { skyTop: [255, 236, 205], skyBottom: [240, 190, 150], accent: [214, 92, 72], ground: [150, 110, 78], ink: [80, 54, 40] },
  { skyTop: [226, 240, 220], skyBottom: [168, 206, 178], accent: [244, 200, 92], ground: [108, 158, 96], ink: [58, 84, 60] },
  { skyTop: [236, 224, 255], skyBottom: [188, 170, 230], accent: [255, 214, 232], ground: [132, 120, 178], ink: [70, 60, 100] },
  { skyTop: [255, 228, 196], skyBottom: [255, 170, 120], accent: [232, 78, 78], ground: [120, 160, 96], ink: [96, 52, 44] },
  { skyTop: [206, 232, 250], skyBottom: [150, 196, 226], accent: [255, 255, 255], ground: [178, 178, 186], ink: [70, 80, 96] },
  { skyTop: [255, 214, 190], skyBottom: [236, 120, 110], accent: [255, 224, 130], ground: [140, 96, 70], ink: [90, 40, 36] },
  { skyTop: [214, 244, 224], skyBottom: [140, 206, 170], accent: [255, 150, 190], ground: [96, 168, 110], ink: [52, 90, 66] },
  { skyTop: [224, 230, 255], skyBottom: [150, 168, 224], accent: [255, 236, 160], ground: [110, 128, 178], ink: [56, 60, 104] },
];

function drawFigure(c: EchoCanvas, x: number, baseY: number, h: number, coat: RGB, skin: RGB): void {
  const headR = h * 0.11;
  c.circle(x, baseY - h + headR, headR, skin);
  c.rect(x - h * 0.13, baseY - h * 0.78, x + h * 0.13, baseY - h * 0.12, coat);
  c.rect(x - h * 0.11, baseY - h * 0.14, x - h * 0.02, baseY, [60, 52, 48]);
  c.rect(x + h * 0.02, baseY - h * 0.14, x + h * 0.11, baseY, [60, 52, 48]);
}

/** 争议照片专用插画：老宅 + 春联 + 日历 + 灯笼 + 十七口人影（示意）。 */
function renderDispute(w: number, h: number, seed: number): Buffer {
  const rng = mulberry32(seed);
  const c = new EchoCanvas(w, h);
  const p = ECHO_PALETTES[2];
  const horizon = Math.round(h * 0.72);
  c.vGradient(0, horizon, [255, 226, 190], [238, 178, 138]);
  c.vGradient(horizon, h, [156, 116, 82], [112, 82, 58]);
  // 太阳
  c.circle(w * 0.82, h * 0.16, Math.min(w, h) * 0.06, [255, 236, 170]);
  // 老宅主体
  const hx = w * 0.12;
  const hw = w * 0.76;
  const hy = h * 0.30;
  c.rect(hx, hy, hx + hw, horizon + h * 0.04, [214, 196, 168]);
  c.triangle(hx - w * 0.05, hy + 2, hx + hw / 2, hy - h * 0.16, hx + hw + w * 0.05, hy + 2, [150, 64, 52]);
  // 门
  c.rect(w * 0.44, hy + h * 0.10, w * 0.56, horizon, [96, 58, 40]);
  c.circle(w * 0.545, (hy + h * 0.10 + horizon) / 2, 2.2, [224, 190, 96]);
  // 红春联两条 + 横批（上面的深色小色块模拟字迹）
  const couplet: RGB = [178, 44, 38];
  c.rect(w * 0.40, hy + h * 0.08, w * 0.435, horizon - h * 0.02, couplet);
  c.rect(w * 0.565, hy + h * 0.08, w * 0.60, horizon - h * 0.02, couplet);
  c.rect(w * 0.42, hy + h * 0.035, w * 0.58, hy + h * 0.085, couplet);
  for (let i = 0; i < 6; i += 1) {
    const yy = hy + h * 0.12 + i * h * 0.045;
    c.rect(w * 0.408, yy, w * 0.427, yy + h * 0.02, [245, 220, 150]);
    c.rect(w * 0.573, yy, w * 0.592, yy + h * 0.02, [245, 220, 150]);
  }
  // 墙上日历（年份争议的视觉焦点：红顶 + 网格 + 问号圆点）
  const calX = w * 0.20;
  const calY = hy + h * 0.10;
  const calW = w * 0.13;
  const calH = h * 0.20;
  c.rect(calX, calY, calX + calW, calY + calH, [250, 246, 236]);
  c.rect(calX, calY, calX + calW, calY + calH * 0.18, [190, 60, 52]);
  for (let r = 0; r < 4; r += 1) {
    for (let k = 0; k < 5; k += 1) {
      c.rect(calX + calW * (0.12 + k * 0.18), calY + calH * (0.32 + r * 0.16), calX + calW * (0.20 + k * 0.18), calY + calH * (0.40 + r * 0.16), [120, 100, 80], 180);
    }
  }
  c.circle(calX + calW / 2, calY + calH * 0.86, calW * 0.13, [178, 44, 38]);
  // 窗
  c.rect(w * 0.26, hy + h * 0.12, w * 0.36, hy + h * 0.24, [190, 222, 236]);
  c.rect(w * 0.70, hy + h * 0.12, w * 0.80, hy + h * 0.24, [190, 222, 236]);
  c.rect(w * 0.308, hy + h * 0.12, w * 0.312, hy + h * 0.24, [120, 90, 60]);
  c.rect(w * 0.748, hy + h * 0.12, w * 0.752, hy + h * 0.24, [120, 90, 60]);
  // 灯笼
  for (const lx of [w * 0.38, w * 0.62]) {
    c.rect(lx - 1, hy - h * 0.02, lx + 1, hy + h * 0.06, [90, 60, 40]);
    c.circle(lx, hy + h * 0.10, w * 0.028, [214, 52, 44]);
    c.rect(lx - w * 0.02, hy + h * 0.155, lx + w * 0.02, hy + h * 0.175, [224, 190, 96]);
  }
  // 枣树（左侧）
  c.rect(w * 0.045, horizon - h * 0.30, w * 0.075, horizon, [110, 78, 52]);
  c.circle(w * 0.06, horizon - h * 0.34, w * 0.075, [96, 140, 84]);
  c.circle(w * 0.02, horizon - h * 0.28, w * 0.05, [86, 130, 78]);
  c.circle(w * 0.10, horizon - h * 0.28, w * 0.05, [120, 176, 104]);
  // 十七口人：两排示意（后排 9、前排 8）
  const coats: RGB[] = [[60, 72, 96], [120, 52, 44], [70, 100, 84], [150, 110, 60], [90, 70, 110], [140, 60, 60]];
  const skins: RGB = [232, 196, 168];
  for (let row = 0; row < 2; row += 1) {
    const count = row === 0 ? 9 : 8;
    const baseY = horizon + h * (row === 0 ? 0.10 : 0.20);
    const figH = h * (row === 0 ? 0.20 : 0.24);
    for (let i = 0; i < count; i += 1) {
      const x = w * (0.16 + (i + 0.5) * (0.68 / count)) + (row === 1 ? w * 0.012 : 0);
      drawFigure(c, x, baseY, figH * (0.92 + rng() * 0.12), coats[Math.floor(rng() * coats.length)], skins);
    }
  }
  // 地面雪点（少量半透明圆点，不做全屏高噪颗粒以保证 PNG 体积可控）。
  for (let i = 0; i < 36; i += 1) {
    c.circle(rng() * w, horizon + rng() * (h - horizon), 1.6, [255, 255, 255], 120);
  }
  return c.toPng();
}

/** 普通 799 张照片：按确定性 motif/调色板绘制风格化家庭记忆插画。 */
function renderGeneric(def: EchoPhotoDef, w: number, h: number): Buffer {
  const rng = mulberry32(def.seed);
  const c = new EchoCanvas(w, h);
  const p = ECHO_PALETTES[def.paletteIndex % ECHO_PALETTES.length];
  const horizon = Math.round(h * (0.58 + rng() * 0.08));
  c.vGradient(0, horizon, p.skyTop, p.skyBottom);
  c.vGradient(horizon, h, p.ground, [Math.round(p.ground[0] * 0.72), Math.round(p.ground[1] * 0.72), Math.round(p.ground[2] * 0.72)]);
  c.circle(w * (0.18 + rng() * 0.64), h * (0.14 + rng() * 0.16), Math.min(w, h) * (0.07 + rng() * 0.03), p.accent, 255);

  const motif = def.motif % 5;
  if (motif === 0) {
    const hw = w * 0.34;
    const hx = w * 0.5 - hw / 2 + (rng() - 0.5) * w * 0.1;
    const hy = horizon - h * 0.22;
    c.rect(hx, hy, hx + hw, horizon + h * 0.02, p.ink);
    c.triangle(hx - w * 0.04, hy, hx + hw / 2, hy - h * 0.16, hx + hw + w * 0.04, hy, [178, 74, 60]);
    c.rect(hx + hw * 0.42, hy + h * 0.08, hx + hw * 0.58, horizon, [238, 220, 180]);
    c.rect(hx + hw * 0.12, hy + h * 0.07, hx + hw * 0.3, hy + h * 0.16, [190, 226, 240]);
    c.rect(hx + hw * 0.7, hy + h * 0.07, hx + hw * 0.88, hy + h * 0.16, [190, 226, 240]);
  } else if (motif === 1) {
    c.vGradient(horizon, h, [96, 170, 214], [40, 104, 168]);
    for (let i = 0; i < 7; i += 1) {
      const y = horizon + ((i + 1) / 8) * (h - horizon);
      for (let x = 0; x < w; x += 6) {
        c.rect(x, y + Math.sin((x / w) * Math.PI * 4 + i) * 2, x + 4, y + 1, [230, 246, 255], 160);
      }
    }
    const bx = w * 0.5;
    const by = horizon + h * 0.12;
    c.triangle(bx - w * 0.05, by, bx + w * 0.05, by, bx, by - h * 0.16, [250, 250, 245]);
    c.rect(bx - w * 0.07, by, bx + w * 0.07, by + h * 0.02, p.ink);
  } else if (motif === 2) {
    const ty = horizon - h * 0.02;
    c.rect(w * 0.12, ty, w * 0.88, ty + h * 0.05, p.ink);
    c.rect(w * 0.18, ty + h * 0.05, w * 0.22, h, p.ink);
    c.rect(w * 0.78, ty + h * 0.05, w * 0.82, h, p.ink);
    c.circle(w * 0.5, ty - h * 0.05, h * 0.07, [226, 196, 140]);
    c.rect(w * 0.42, ty - h * 0.05, w * 0.58, ty - h * 0.01, [206, 170, 110]);
  } else if (motif === 3) {
    const tx = w * (0.3 + rng() * 0.4);
    c.rect(tx - w * 0.02, horizon - h * 0.2, tx + w * 0.02, horizon, [110, 78, 52]);
    c.circle(tx, horizon - h * 0.24, w * 0.13, p.ground);
    c.circle(tx - w * 0.08, horizon - h * 0.18, w * 0.09, [86, 140, 84]);
    c.circle(tx + w * 0.09, horizon - h * 0.19, w * 0.09, [120, 176, 104]);
    for (let i = 0; i < 14; i += 1) {
      c.circle(rng() * w, horizon + rng() * (h - horizon), Math.max(2, w * 0.012), [255, 150 + Math.floor(rng() * 80), 190]);
      c.circle(rng() * w, horizon + rng() * (h - horizon), 1.5, p.accent);
    }
  } else {
    // 合影人影 motif
    const coats: RGB[] = [[60, 72, 96], [120, 52, 44], [70, 100, 84], [150, 110, 60], [90, 70, 110]];
    for (let i = 0; i < 6; i += 1) {
      const x = w * (0.14 + (i + 0.5) * (0.72 / 6));
      drawFigure(c, x, h * 0.92, h * (0.34 + rng() * 0.08), coats[Math.floor(rng() * coats.length)], [232, 196, 168]);
    }
  }
  return c.toPng();
}

export function renderEchoPhotoPng(id: string, width: number, height: number): Buffer {
  const ds = buildEchoDataset();
  const photo = ds.photos.find((p) => p.id === id);
  if (!photo) throw new Error(`echo photo not found: ${id}`);
  if (photo.dispute) return renderDispute(width, height, photo.seed);
  return renderGeneric(photo, width, height);
}

/** 供验证/日志使用的夹具摘要。 */
export function echoDatasetSummary(ds: EchoDataset = buildEchoDataset()): {
  photos: number;
  pairs: number;
  speakers: number;
  statements: number;
  originals: number;
  correctionsPending: number;
  minChars: number;
  maxChars: number;
  anchorLongChars: number;
} {
  const originals = ds.statements.filter((s) => s.kind === 'original');
  const lengths = originals.map((s) => s.charCount);
  return {
    photos: ds.photos.length,
    pairs: ds.pairs.length,
    speakers: ds.speakers.length,
    statements: ds.statements.length,
    originals: originals.length,
    correctionsPending: ds.statements.filter((s) => s.kind === 'correction' && !s.initialDelivered).length,
    minChars: Math.min(...lengths),
    maxChars: Math.max(...lengths),
    anchorLongChars: ds.statements.find((s) => s.uid === LONG_EXPAND_UID)!.charCount,
  };
}
