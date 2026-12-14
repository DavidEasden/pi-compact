/** 规则只用于提高优先级，不作为判定用户授权或事实的依据。新增语言时只需增加一项。 */
interface LanguagePack {
  constraint: RegExp;
  decision: RegExp;
  history: RegExp;
  topic: RegExp;
  control: RegExp;
  sensitive: RegExp;
  stop: string;
  durable?: RegExp;
  preference?: RegExp;
}

const packs: Record<string, LanguagePack> = {
  zh: {
    constraint: /更正|纠正|改为|改成|只(?:能|改|修改|使用|允许|保留|做|检查)|仅|不要|不得|禁止|必须|保留|不能|不允许/,
    decision: /(?:决定|确定|确认)(?:采用|使用|保留|继续|选用)|就用|选用/,
    history: /之前|原来|上次|刚才|当时|先前|历史|此前|前面|前文|回顾|回查/,
    topic: /方案|决定|约定|决策|选择/,
    control: /请?继续(?:任务)?|接着做|好(?:的)?|收到|谢谢/,
    sensitive: /密码|密钥|口令|访问令牌|凭证/, stop: "之前 上次 先前 刚才 历史",
  },
  en: {
    constraint: /\b(?:instead|correction|only|must|keep|preserve|never|do not|don['’]t)\b/,
    decision: /\b(?:decided|we will use|let['’]s use|go with)\b/,
    history: /\b(?:previous|earlier|last time|recall|before)\b/,
    topic: /\b(?:decisions?|approach|decided)\b/,
    control: /(?:please )?continue|go on|ok(?:ay)?|thanks/,
    sensitive: /password|secret|credential|api[_ -]?key|access[_ -]?token|bearer\s|private[_ -]?key/,
    stop: "previous earlier recall before",
  },
  ja: {
    constraint: /しないで|ないでください|禁止|必ず|のみ使用|訂正|に変更|してはいけ/,
    decision: /に決め(?:た|ました)|に決定し(?:た|ました)|を採用し(?:ます|た|ました)|を使うことにし(?:た|ました)/,
    history: /以前|前回|過去|先ほど|さっき|これまで/,
    topic: /決定|方針|決めた|選択|プラン/,
    control: /続けて(?:ください)?|続行|了解(?:です)?|はい|ありがとう(?:ございます)?/,
    sensitive: /パスワード|秘密鍵|認証情報|アクセスキー|トークン/, stop: "以前 前回 続け ください まで について これ その",
    durable: /今後|常に|いつも|このプロジェクト|デフォルト/, preference: /を好みます|が好きです|を優先/,
  },
  ko: {
    constraint: /하지\s*마(?:세요|십시오)|하면\s*안|금지|반드시|해야\s*합니다|만\s*사용|정정/,
    decision: /(?:결정|채택|선택)했(?:습니다|다|어요)|기로\s*했(?:습니다|다|어요)/,
    history: /이전|지난번|앞서|과거|아까/,
    topic: /결정|방침|방안|선택|계획/,
    control: /계속(?:해|해요|하세요|해\s*주세요)?|네|좋아요|감사합니다/,
    sensitive: /비밀번호|암호|인증\s*정보|비밀\s*키|접근\s*토큰/, stop: "이전 지난번 앞서 계속해 주세요 대한",
    durable: /항상|앞으로|이\s*프로젝트|기본적으로/, preference: /선호합니다|우선합니다/,
  },
  es: {
    constraint: /\b(?:no (?:subas|subir|uses|usar|envíes|enviar|debes|cambies|modifiques)|nunca|prohibido|debes|solamente|corrección|en su lugar)\b/,
    decision: /\b(?:decidimos|he decidido|hemos decidido|acordamos|usaremos|optamos por)\b/,
    history: /\b(?:anterior(?:es)?|antes|previa|previo|última vez|recuerda)\b/,
    topic: /decisi[oó]n|enfoque|acuerdo|estrategia/,
    control: /contin[uú]a(?: por favor)?|sigue|vale|gracias|de acuerdo|sí/,
    sensitive: /contraseña|clave (?:privada|de api|de acceso)|credencial|secreto/, stop: "anterior antes favor sigue los las por que del una este esta",
    durable: /\b(?:siempre|en este proyecto|por defecto|a partir de ahora)\b/, preference: /\b(?:prefiero|preferimos)\b/,
  },
  fr: {
    constraint: /\b(?:ne\b[^.!?\n]{0,60}\b(?:pas|jamais)|interdit|uniquement|obligatoire|il faut|correction|au lieu de)\b/,
    decision: /(?:avons|ai|a) décidé|nous utiliserons|nous avons choisi/,
    history: /précédent|auparavant|dernière fois|plus tôt|rappelle/,
    topic: /décision|approche|choix|stratégie/,
    control: /continue[rz]?|d['’]accord|merci|oui|bien reçu/,
    sensitive: /mot de passe|clé (?:privée|secrète|api)|identifiant|jeton d['’]accès/, stop: "précédente précédent avec les des une pour que dans suis vous nous",
    durable: /toujours|désormais|par défaut|dans ce projet/, preference: /je préfère|nous préférons/,
  },
  de: {
    constraint: /\b(?:nicht|niemals|verboten|ausschließlich|muss|nur|korrektur|stattdessen)\b/,
    decision: /\b(?:entschieden|beschlossen|wir verwenden|wir nehmen)\b/,
    history: /früher|vorher|vorig|letztes mal|damals|bisher/,
    topic: /entscheidung|ansatz|beschluss|vorgehen/,
    control: /weiter|weiter bitte|bitte weiter|mach weiter|danke|ja|verstanden/,
    sensitive: /passwort|kennwort|geheimnis|zugangsdaten|privater schlüssel|api.schlüssel/, stop: "früheren vorherige bitte weiter der die das den und für mit folge",
    durable: /immer|künftig|standardmäßig|in diesem projekt|ab jetzt/, preference: /ich bevorzuge|wir bevorzugen/,
  },
  ru: {
    constraint: /(?:^|[^\p{L}])(?:не\s+(?:загруж|использ|отправ|меня|изменя|нужно)|нельзя|запрещ|обязательно|только|исправление|вместо)/u,
    decision: /(?:^|[^\p{L}])(?:решил[аи]?|решено|выбрали|будем использовать)(?!\p{L})/u,
    history: /предыдущ|прошл|ранее|раньше|напомни/,
    topic: /решени|подход|выбор|план/,
    control: /продолж(?:ай|айте|ить)|дальше|спасибо|да|хорошо/,
    sensitive: /парол|секрет|закрытый ключ|ключ доступа|уч[её]тные данные/, stop: "предыдущему ранее пожалуйста следуйте это как что для",
    durable: /всегда|в этом проекте|по умолчанию|отныне/, preference: /предпочитаю|предпочитаем/,
  },
  ar: {
    constraint: /(?:^|\s)(?:لا\s+(?:ت|ن)|ممنوع|يجب|فقط|تصحيح|بدلاً من)/,
    decision: /(?:^|\s)(?:قررنا|قررت|اخترنا|اتفقنا|سنعتمد)/,
    history: /السابق|سابقًا|سابقا|الماضي|من قبل|ذكّرني/,
    topic: /قرار|خطة|نهج|اختيار/,
    control: /تابع|استمر|أكمل|نعم|حسنا|شكرا|شكرًا/,
    sensitive: /كلمة (?:المرور|السر)|مفتاح (?:خاص|الوصول)|رمز الوصول|بيانات الاعتماد/, stop: "السابق السابقة قبل فضلك اتبع هذا هذه على التي",
    durable: /دائم(?:ًا|ا)|في هذا المشروع|من الآن|افتراضي/, preference: /أفضل|نفضل/,
  },
  th: {
    constraint: /อย่า|ห้าม|จ(?:ำ|\u0e4d\u0e32)เป็นต้อง|ต้องใช้|เท่านั้น|แก้เป็น/,
    decision: /ตัดสินใจ(?:ใช้|เลือก|ว่า|แล้ว)|ตกลงใช้|เราเลือกใช้/,
    history: /ก่อนหน้านี้|ก่อนหน้า|ครั้งก่อน|ที่ผ่านมา|เดิม/,
    topic: /ตัดสินใจ|แนวทาง|แผน|ข้อตกลง/,
    control: /ท(?:ำ|\u0e4d\u0e32)ต่อ|ด(?:ำ|\u0e4d\u0e32)เนินการต่อ|ต่อเลย|ตกลง|ขอบคุณ|ครับ|ค่ะ/,
    sensitive: /รหัสผ่าน|กุญแจส่วนตัว|โทเค็น|ข้อมูลรับรอง/, stop: "ก่อน หน้า นี้ ทำ ตาม การ กรุณา ที่",
    durable: /เสมอ|ในโครงการนี้|ตั้งแต่นี้|ค่าเริ่มต้น/, preference: /ฉันชอบ|ผมชอบ|ต้องการใช้/,
  },
};

const rules = Object.values(packs).map((pack) => ({
  ...pack, constraint: new RegExp(pack.constraint.source, "iu"), decision: new RegExp(pack.decision.source, "iu"),
}));
const union = (key: "constraint" | "decision" | "history" | "topic" | "control" | "sensitive") =>
  rules.map((pack) => "(?:" + pack[key].source + ")").join("|");
export const constraint = new RegExp(union("constraint"), "iu");
export const decision = new RegExp(union("decision"), "iu");
export const historyIntent = new RegExp(union("history"), "iu");
export const decisionTopic = new RegExp(union("topic"), "iu");
export const controlOnly = new RegExp("^(?:" + union("control") + ")[。.!！؟،\\s]*$", "iu");
export const stopTokens = new Set(rules.flatMap((pack) => pack.stop.normalize("NFKC").split(" ")));
const sensitive = new RegExp(union("sensitive"), "iu");
export const isSensitive = (text: string) => sensitive.test(text.normalize("NFKC").replace(/\s+/gu, " "));

export const isDecision = (text: string) => !/[?？؟]/u.test(text) && decision.test(text)
  && !/(?:not|never|n't)\s+decided|未决定|没有决定|未決定|no decidimos|pas décidé|nicht entschieden|не решили/iu.test(text);

// 持续性标记和意图必须来自同一语言包；中英文保留原来的更细粒度门槛。
export const durableKind = (text: string): "preference" | "constraint" | "decision" | undefined => {
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const pack of rules) {
    if (!pack.durable?.test(normalized)) continue;
    if (pack.preference?.test(normalized)) return "preference";
    if (pack.constraint.test(normalized)) return "constraint";
    if (pack.decision.test(normalized) && isDecision(normalized)) return "decision";
  }
};
