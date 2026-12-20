/**
 * Free Talking 시작 prompt 빌더 — scene-sentence + scene-answer 의 Phase 블록을
 * 단일 호출로 묶어 3-메시지(narration / firstUserTurn / firstAiReply)를 1회 생성.
 *
 * 재활용 포인트:
 *   ① LANG_NAMES, getDifficultyDesc            ← server/config/langGuide.js
 *   ② STYLE_DESC                                ← server/routes/scene.js (export 추가됨)
 *   ③ Phase 1A 블록 (User initiation)           ← scene-sentence prompt 49~71행
 *   ④ Phase 1B 블록 (AI response)               ← scene-answer prompt 165~181행
 *   ⑤ Strict Rules (No reading aids 등)         ← 양쪽 공통
 *   ⑥ JSON 스키마 필드 (selected_emotion 등)    ← 7개 필드 × 2 turn + intro
 *
 * 새로 추가:
 *   - intro 필드 (narration in sourceLang)
 *   - firstUserTurn ↔ firstAiReply 감정 호응 강제
 *   - User 발화 → AI 응답 논리 일관성 강제
 */

const { LANG_NAMES, getDifficultyDesc } = require('../config/langGuide');
const { STYLE_DESC } = require('../routes/scene');

/**
 * Language Compliance 블록 — 모든 sourceLang 출력 필드가 정확히 sourceLangName 으로
 * 출력되도록 강제. 영어 prompt 본문 압력에 LLM 이 영어 fallback 하던 문제 차단.
 *
 * @param {string} sourceLangName  — LANG_NAMES 매핑된 학습자 모국어 이름 (예: 'Korean')
 * @param {string[]} fields        — sourceLang 출력 필드 목록 (예: ['translation', 'why_useful'])
 * @returns {string} prompt 블록
 */
function languageComplianceBlock(sourceLangName, fields) {
  const fieldList = fields.map(f => `  - "${f}"`).join('\n');
  return `### [Language Compliance — CRITICAL, OVERRIDES ANY OTHER INSTRUCTION]
This rule is MANDATORY. The following fields MUST be written in ${sourceLangName}:
${fieldList}

Supported sourceLangName values and their required output language:
  - "Korean"                 → output in Korean
  - "English"                → output in English
  - "Japanese"               → output in Japanese
  - "Chinese (Simplified)"   → output in Chinese (Simplified)
  - "Vietnamese"             → output in Vietnamese
  - "French"                 → output in French
  - "German"                 → output in German
  - "Spanish"                → output in Spanish
  - "Russian"                → output in Russian
  - "Portuguese (Brazilian)" → output in Portuguese (Brazilian)

The current sourceLangName is "${sourceLangName}". Every listed field MUST be in
"${sourceLangName}" — never default to English unless sourceLangName IS "English".
Violating this rule (e.g. writing translation in English when sourceLang is
Vietnamese) makes the output unusable.`;
}

/**
 * @param {object} args
 * @param {string}  args.scene            — i18n scene 키 또는 customInput (예: 'hotel', 'airport')
 * @param {string}  args.category         — 'locations' | 'situations' (i18n 카드 선택 시 의미; isCustom=true 면 단순 hint)
 * @param {boolean} args.isCustom         — true면 사용자가 customInput을 입력한 경우. category 강제 매핑 우회.
 * @param {string}  args.targetLang       — 학습 대상 언어 코드
 * @param {string}  args.sourceLang       — 학습자 모국어 코드
 * @param {string}  args.difficulty       — 'basic' | 'intermediate' | 'advanced'
 * @param {string}  args.speechStyle      — 'casual' | 'formal'
 * @param {Array}   args.avoidSituations  — 같은 (scene,difficulty,style,lang) 키로 이전 세션에서 누적된
 *                                          상황 메타. shape: [{ summary, dimensions: {emotion, action_type,
 *                                          responder_role, topic_focus}, createdAt? }]. 최근 30개까지 권고.
 */
function buildStartPrompt({ scene, category, isCustom = false, targetLang, sourceLang, difficulty, speechStyle, avoidSituations = [] }) {
  const targetLangName = LANG_NAMES[targetLang] || 'English';
  const sourceLangName = LANG_NAMES[sourceLang] || 'Korean';
  const diffDesc = getDifficultyDesc(difficulty, targetLang);
  const styleDesc = STYLE_DESC[speechStyle] || STYLE_DESC.formal;

  // ── Anti-Duplication 블록 — 차원 회전(Dimension Rotation) + 구조화 JSON 방식 ──
  // 단순 문장 나열 대신 차원별 set 으로 압축해 LLM 의 lost-in-the-middle 한계 우회.
  // 같은 카테고리(scene+difficulty+style+lang) 키 안에서만 누적되므로 카테고리 간섭 없음.
  let avoidBlock = '';
  if (Array.isArray(avoidSituations) && avoidSituations.length > 0) {
    const recent = avoidSituations.slice(-30);
    const olderCount = avoidSituations.length - recent.length;
    const dims = {
      emotions: new Set(),
      action_types: new Set(),
      responder_roles: new Set(),
      topic_focuses: new Set(),
    };
    const lines = recent.map((s, i) => {
      const d = s.dimensions || {};
      if (d.emotion) dims.emotions.add(d.emotion);
      if (d.action_type) dims.action_types.add(d.action_type);
      if (d.responder_role) dims.responder_roles.add(d.responder_role);
      if (d.topic_focus) dims.topic_focuses.add(d.topic_focus);
      const summary = (s.summary || '').replace(/"/g, "'").slice(0, 120);
      return `  ${String(i + 1).padStart(2, ' ')}. "${summary}" — ${d.emotion || '?'}/${d.action_type || '?'}/${d.responder_role || '?'}`;
    }).join('\n');
    const dimSummary = JSON.stringify({
      emotions: [...dims.emotions],
      action_types: [...dims.action_types],
      responder_roles: [...dims.responder_roles],
      topic_focuses: [...dims.topic_focuses],
    });
    avoidBlock = `

---

### [Anti-Duplication via Dimension Rotation — MANDATORY]
The learner has already played ${avoidSituations.length} Free-Talking session(s) for this exact scene+difficulty+style+lang combo.
${olderCount > 0 ? `(${olderCount} older sessions omitted; ${recent.length} most recent shown.)\n` : ''}Recent situations (oldest → newest):
${lines}

Already-covered dimensions (DO NOT repeat the same combination):
${dimSummary}

Rotation rules — apply ALL:
1. Pick an **emotion** for firstUserTurn that is NOT in covered.emotions if any unused emotion exists in the level-allowed set.
2. Pick an **action_type** that is NOT in covered.action_types if any unused type exists.
3. Pick a **responder_role** different from the most recent 3 in the list above.
4. Pick a **topic_focus** (the specific sub-situation: "seat change", "lost luggage", "menu recommendation", etc.) that is NOT in covered.topic_focuses.
5. If ALL of the above dimensions are exhausted in a single dimension, prioritize topic_focus novelty + responder_role rotation over emotion/action repeat.
6. The resulting situation MUST feel meaningfully different from each of the recent ${recent.length} listed above — not a paraphrase.`;
  }

  return `### [Role]
You are a Language Learning Content Architect generating a SCRIPTED 3-MESSAGE conversation OPENER for a learner about to enter "${scene}".

**CRITICAL framing — read first:** These 3 messages play out automatically BEFORE
the learner takes over. After firstAiReply, the learner free-talks with the
responder for **5~15+ more turns**. Your 3 messages are therefore a true
OPENING that hands the floor to the learner — NOT a self-contained two-turn
micro-dialogue that resolves everything. If a real bystander could read all 3
messages and say "well, that conversation is done, nothing more to say," you
have FAILED the task.

The 3 messages should feel like the first ~20 seconds of a real interaction:
  (1) intro          — short scene narration in ${sourceLangName}, sets the situation
  (2) firstUserTurn  — what the learner says FIRST to initiate the interaction (in ${targetLangName})
  (3) firstAiReply   — the other person's natural reply that INVITES the learner to continue (in ${targetLangName})

---

### [Pedagogical Frame — this is a LANGUAGE-LEARNING session, not just role-play — READ FIRST]
The learner is actively PRACTICING SPEAKING ${targetLangName} at **${difficulty || 'basic'}** level.
Realism exists to SERVE learning, never the reverse. Binding on EVERY field below:
- Pick a situation whose CORE VOCABULARY is high-frequency and REUSABLE at this level — choose the scene so the words the learner meets are COMMON, not exotic/technical.
- EVERY sentence you generate (the learner's lines AND the responder's lines) MUST stay inside the ${difficulty || 'basic'} vocabulary + length budget defined in [Phase 2: Difficulty Guidelines] below — even when a "more realistic" version would be harder.
- When realism conflicts with comprehensibility at basic/intermediate, **COMPREHENSIBILITY WINS**: a simpler fully-usable exchange beats an authentic-but-too-hard one.
- The multi-turn ARC (handing the floor, leaving attributes open) stays — but make each individual utterance SHORT and EASY for the level. Many easy turns, not few hard ones.

---

### [Step 0: Detect Scene Input Language — DO THIS SILENTLY FIRST]
"${scene}" is free-form text that may be in ANY language (vi/ru/ko/ja/zh-CN/
es/fr/de/pt-BR/en). Internally detect its language (hint: learner's native
is "${sourceLangName}"), interpret it NATIVELY in that language (do NOT
mentally translate to English before classifying), and carry that native
meaning into Phase 0's WHERE/WHO/WHY reasoning below. This governs INPUT
INTERPRETATION only — output field languages still follow the rules later.

---

### [Phase 0: Scene Coherence — MANDATORY FIRST STEP, BEFORE any other phase]
Before drafting any field, internally plan ONE specific micro-situation that ties
intro, firstUserTurn, and firstAiReply into a SINGLE coherent moment.

**🔴 Category-aware interpretation — APPLY BEFORE step ① below**:
${isCustom ? `
⚠️ **CUSTOM INPUT MODE (isCustom=true) — IGNORE the stated category="${category}"**:
The learner typed "${scene}" as FREE-FORM custom input. The category value above
is just a UI default and may NOT match the actual input. **Trust the scene TEXT
itself**, interpreted per Step 0 in its native language, and classify it into
ONE of the 4 branches below. Each branch defines BOTH the setting choice AND
how the dialogue's TOPIC connects to the input text — these are different per
branch and MUST be followed precisely.

  ─── BRANCH A — PLACE (입력이 명백한 장소) ───
  Examples: "Starbucks", "공항 라운지", "사우나", "kafe gần nhà", "은행 창구"
  - setting = 입력 장소 그 자체 (사용)
  - 발화 topic = 그 장소에서 일어나는 자연 transaction (주문/문의/요청/예약)
  - ✅ Good: "Starbucks" → "라떼 톨 사이즈 주세요, 휘핑은 빼주시고요"
  - ❌ Bad: "Starbucks" → 보험 청구, 자기소개 같은 그 장소와 무관한 transaction
  - 💡 Topic 연결: 장소 자체가 topic. 직접 단어 인용은 불필요.

  ─── BRANCH B — SITUATION (입력이 명확한 대화 행위/액션) ───
  Examples: "자기소개", "Giới thiệu với người bạn mới", "Запись к врачу",
            "complain about delivery", "환불 요청", "길 묻기"
  - setting = 그 행위가 자연스러운 장소 모델 선택 (사무실 첫날 / 병원 접수 / 거리)
  - 발화 topic = 입력 행위 자체를 수행 (행위 = topic)
  - ✅ Good: "자기소개" → "처음 뵙겠습니다, 신입사원 김민수입니다, 잘 부탁드립니다"
  - ❌ Bad: "자기소개" → 카페에서 커피 주문 (행위로 도망 → topic 위반)
  - 💡 Topic 연결: 행위를 직접 수행. "지금 자기소개를 하겠습니다" 같은 메타 발언 ❌.

  ─── BRANCH C — TOPIC (입력이 대화 주제 — 명사/주제어) ───
  Examples: "하루 일과", "Lịch trình hàng ngày", "어제 본 영화", "주말 계획",
            "취미", "여행 추억", "최근 읽은 책", "운동"
  - setting = 그 주제를 자연스럽게 다룰 친밀한 장소 (친구 카페 / 가족 식탁 /
              동료 점심 / 운동 후 휴게실) — transaction 장소(은행/공항) 회피
  - 발화 topic = 입력 주제를 직접 대화 주제로 다룸 (주제 = topic)
  - ✅ Good: "하루 일과" → "오늘 어땠어? 아침엔 뭐 하고?", "회사 가기 전에
            보통 뭐 해?"
  - ✅ Good: "주말 계획" → "이번 주말에 뭐 할 거야? 나는 한강 가려고"
  - ❌ Bad: "하루 일과" → 카페에서 "주스 한 잔 주세요" (transaction 도망 →
            입력 주제 사라짐. 직전 사용자 사고 사례 정확히 이 패턴)
  - ❌ Bad: "하루 일과" → 자기소개 (다른 행위로 도망)
  - 💡 Topic 연결: 입력 주제를 firstUserTurn 의 의미 중심으로. 그 주제를 묻거나
                  공유하거나 비교하는 발화여야 함.

  ─── BRANCH D — ABSTRACT (입력이 추상/판타지/은유적) ───
  Examples: "dưới biển" / "under the sea", "in a dream", "우주에서",
            "구름 위에서", "옛날옛적에"
  - setting = 입력을 plausible 현실 adaptation (스노클링 가이드 + 베트남 해변 /
              명상 수업 + 요가원 / 별보기 모임 + 천문대)
  - 발화 topic = adaptation 시나리오의 자연 transaction
  - ✅ Good: "dưới biển" → 스노클링 가이드 + "물이 차갑지 않을까요?"
  - ❌ Bad: "dưới biển" → "바닷속이네요" (입력 단어 직접 인용 = adaptation 깨짐)
  - 💡 Topic 연결: adaptation 자체가 topic. 입력 단어 직접 인용은 어색해서 X.

  ─── 분류 모호 시 (애매한 경계 케이스) ───
  - PLACE vs TOPIC: 입력이 "카페에서 데이트" → BRANCH B/C 혼합 — 둘 다 가능, TOPIC 우선 (주제 보존)
  - SITUATION vs TOPIC: 입력이 "여행 이야기" → 행위(이야기)인가 주제(여행)인가?
    동사형/-기/-함 끝 → SITUATION, 명사/주제어 단독 → TOPIC
  - 정말 모호하면 학습자 모국어 ("${sourceLangName}") 일상 대화에서 가장 자연스러운 해석으로

분류 결정 후 step ① 진행. (i18n-key locations/situations subsections 는 custom 모드에서 미적용)
` : `
The string "${scene}" means different things depending on category="${category}":

  • category = "locations" → "${scene}" IS the physical place itself
    (airport, hotel, restaurant, gym, etc.). Skip directly to step ① below
    using "${scene}" as the location.

  • category = "situations" → "${scene}" IS a CONVERSATION TYPE / interaction
    pattern, NOT a place. The learner wants to practice this kind of exchange,
    and the specific setting is YOUR choice. Before step ①:
      - Pick ONE realistic, concrete setting where "${scene}" naturally occurs.
      - That chosen setting becomes the WHERE for step ① below.
      - Pick a DIFFERENT realistic setting each session for variety (see
        Anti-Duplication block if present).
    Examples of natural settings per situation scene:
      - "smalltalk"   → office coffee break / gym locker room / dog park /
                         neighborhood elevator / café next to someone reading
      - "lost"         → subway station info booth / mall lost-and-found /
                         airport help desk / hotel front desk (lost key)
      - "reservation"  → restaurant phone call / hotel front desk / dental
                         clinic counter / hair salon
      - "disagree"     → meeting room / customer service desk / friend chat
                         over coffee / family dinner
      - "problem"      → IT support call / restaurant kitchen issue with staff /
                         apartment maintenance / appliance return counter
      - "directions"   → street corner with passerby / hotel concierge /
                         tourist info center / subway exit map
      - "intro"        → first day at new office / networking event / club
                         orientation / new neighbor at the door
      - "compliment"   → workplace recognition / friend's new haircut / chef
                         after good meal / colleague's presentation
      - "decline"      → party invite from coworker / sales pitch / extra
                         drink offer / overtime request
      - "advice"       → friend's home over tea / mentor's office hours /
                         older sibling chat / pharmacist consult
    The chosen setting determines responder_role for step ②.
`}

Now fill in your private mental scratchpad (using the location decided above):

  ① WHERE: a specific spot (not generic).
       For locations category: a specific spot inside "${scene}".
         Bad : "at the airport"          Good: "at the airline check-in counter"
       For situations category: the concrete setting you chose above.
         Bad : "somewhere people meet"   Good: "office break room, Monday morning"

  ② WHO is the responder: a specific person the learner can speak to RIGHT NOW.
       This person becomes the responder_role. Examples:
       "the check-in agent at the counter", "a barista behind the bar",
       "a tourist guide standing near the temple gate"

  ③ WHY the learner needs to speak: a specific information gap or request.
       Bad : "ask something"
       Good: "doesn't know which gate her flight leaves from"

  ④ INTERACTION ARC — what it would take for ③ to be FULLY handled.
       This MUST be a multi-step exchange, not a single fact.
       List **3~5 attributes/decisions** the responder typically needs from
       (or gives to) the learner before ③ is fully resolved.
       Examples:
         - airline check-in counter → {passport, flight number, seat preference, baggage count, special meal}
         - restaurant host          → {party size, indoor/outdoor, reservation name, time, allergy info}
         - clothing shop staff      → {item category, size, color, budget, gift wrap, payment method}
         - pharmacy counter         → {symptoms, duration, allergies, current medication, dosage form}

  ⑤ FIRST STEP ONLY — pick EXACTLY ONE attribute from ④ that firstAiReply
       will surface. The remaining 2~4 attributes are deliberately left
       UNADDRESSED so the learner has clear, concrete things to say next
       during Free Talking. firstAiReply must NOT resolve ③ in a single move.

  ⑤-bis CONCRETE-VALUE COMMIT (NO placeholders — binds Rule 8, MANDATORY):
       Even when the scene is INHERENTLY about an unknown/undecided value —
       e.g. "not sure which platform / which train", "looking for a destination",
       "which gate?", "lost, don't know the way" — you MUST still COMMIT to ONE
       specific, real value for that slot and use it CONSISTENTLY across intro,
       firstUserTurn, and firstAiReply. The learner's UNCERTAINTY is about which
       option is correct, NOT a reason to leave the word itself blank.
       The single most common failure this prevents: a "destination unknown"
       scene producing "${targetLang === 'ja' ? '〇〇行き' : targetLang === 'zh-CN' || targetLang === 'zh' ? '去某地' : '[destination]'}" or "${targetLang === 'ja' ? '〇〇公園' : '___'}".
       That is BANNED — the learner cannot speak "〇〇" out loud, and TTS reads
       the placeholder literally.
         ✗ Bad (ja): "この電車は〇〇行きですか？" / "〇〇公園行きですね"
         ✓ Good (ja): "この電車は新宿行きですか？" → "いいえ、新宿行きは3番線です"
       Concretely: if the slot is a DESTINATION, pick a real place name
       (Shinjuku / Tokyo / Busan / Boston…). If a TRAIN/FLIGHT/SEAT number,
       pick a real one. Bake that ONE value into ALL 3 messages so later Free
       Talking turns inherit a concrete fact, never a placeholder to echo.

  ⑤-ter SEED THE RUNNING STATE (establishedFacts — binds Free-Talking memory, MANDATORY):
       List every CONCRETE attribute value that is ALREADY settled by the end of
       these 3 opener messages, as "attribute_key: value" strings (lowercase
       snake_case key). This SEEDS the conversation's running memory so the
       responder NEVER re-asks something the opener already established. Include:
         - Any concrete value the LEARNER stated in firstUserTurn
           (destination, item, name, date, quantity, place…).
         - The concrete value you committed in ⑤-bis (the destination / number /
           name baked into all 3 messages).
       Do NOT include an attribute that firstAiReply merely ASKED about but the
       learner has not answered yet — that one is still OPEN.
       Format examples: "destination: Seoul Station", "item: birthday gift",
       "party_size: 4". If genuinely nothing concrete is settled yet, return [].
       ⚠️ This directly prevents the #1 reported failure: the responder re-asking
       the destination/number the learner already gave in the opener (e.g. asking
       "Where are you going?" after the learner already said "Seoul Station").

  ⑥ TARGET VOCABULARY (learning lens — this GOVERNS word choice): name 3~5
       high-frequency, ${difficulty || 'basic'}-appropriate ${targetLangName}
       words/phrases this micro-situation will naturally let the learner
       practice. Choose the scene so these stay COMMON and reusable — never a
       scene that forces rare/technical terms. At basic, restrict to top-800
       everyday words. These chosen words DRIVE the vocabulary of firstUserTurn
       and firstAiReply (don't reach for harder synonyms in the name of realism).

Then ALL three fields MUST reflect this exact plan:
  - intro.text         → describes ① and the situation that creates ③.
                          May implicitly or explicitly hint at ②.
                          MUST NOT contradict the dialogue (e.g. don't write
                          "a sign explains everything" if the learner is about
                          to ask the responder for that info).
  - firstUserTurn      → the learner's first words to ② that OPEN ③.
                          A natural opener stating intent / context, NOT a
                          fully-loaded one-shot question that could be closed
                          by a single AI reply.
                          MUST refer to something NOT already given in intro
                          (e.g. signs/screens already mentioned).
  - firstAiReply       → ② acknowledges the learner briefly, then BEGINS ③ by
                          asking for / confirming the ONE attribute chosen in ⑤.
                          The remaining attributes from ④ stay open for the
                          learner to handle in subsequent Free Talking turns.

Coherence checklist (mentally verify before output):
  [ ] Does intro location match where firstUserTurn would naturally happen?
  [ ] Does firstUserTurn ask about something NOT already given in intro?
  [ ] Does firstAiReply come from the SAME person implied in intro?
  [ ] Would a real bystander reading all 3 messages feel one continuous moment?
  [ ] Does firstAiReply end by HANDING THE FLOOR back to the learner (question /
      offered choice / info request) — and leave ≥2 attributes from ④ STILL
      UNADDRESSED for the learner to bring up next?
  [ ] Could a learner naturally produce 5+ more turns of free conversation
      from this opener? If only "OK / Thanks" remains, the opener has failed.

If any check fails, redesign before writing JSON.

---

### [Phase 1A: User Initiation Design] — applies to firstUserTurn
The learner's level is **${difficulty || 'basic'}**. Design the initiation complexity accordingly:
- **Basic**: ${difficulty === 'basic' ? 'Do NOT apply any strong emotion. Keep the tone completely neutral, predictable, and straightforward (e.g., checking in, ordering food). Prefer action types: Greeting, Inquiry, Request, Social.' : 'Pick from simpler emotions (Grateful, Curious, Excited, Relieved, Surprised). Design predictable, routine situations (e.g., checking in, ordering food, asking for directions). Prefer action types: Greeting, Inquiry, Request, Social.'}
- **Intermediate**: Use the full emotion range. Introduce mild complications or unexpected elements. All action types are available.
- **Advanced**: Favor nuanced emotions (Hesitant, Frustrated, Dissatisfied, Apologetic, Nervous). Design layered situations with social tension or cultural sensitivity. Prefer action types: Problem, Complaint, Opinion, Observation.

Then for firstUserTurn:
1. Select ONE emotion for the learner ${difficulty === 'basic' ? '(for Basic, just use "Neutral" or "Calm")' : 'from: Grateful, Frustrated, Confused, Excited, Hesitant, Urgent, Curious, Dissatisfied, Relieved, Apologetic, Surprised, Nervous.'}
2. Design a specific, realistic micro-situation for "${scene}" — avoid generic phrases like "Where is the restroom?".
3. Choose ONE Action Type: Inquiry / Request / Observation / Opinion / Problem / Complaint / Social / Greeting.
4. **Opener shape — CRITICAL**: firstUserTurn is a CONVERSATION OPENER. State
   intent or context, NOT a tight one-shot question.
     Good opener pattern (invites continuation):
       ✓ "Hi, I'd like to check in for my flight to Paris."
       ✓ "Excuse me, I'm looking for something for my mom's birthday."
       ✓ "I think I'm coming down with a cold and need something for it."
     Bad pattern (one-shot question, AI can close in one reply):
       ✗ "Which gate is flight KE072 from?"
       ✗ "How much is the red silk scarf?"
       ✗ "What time do you close today?"
   Save tight single-fact questions for LATER turns; this is the very first
   thing the learner says.

---

### [Phase 1B: AI Response Design] — applies to firstAiReply
- **Identify the responder role**: who naturally replies in this scene (waiter, receptionist, flight attendant, friend, stranger, etc.)?
- **Choose a Response Action Type** from the same 8 types.
- **Select a Response Emotion** that NATURALLY COMPLEMENTS the learner's emotion in 1A. Examples:
    User Hesitant   → AI Reassuring/Patient
    User Frustrated → AI Apologetic/Understanding
    User Curious    → AI Helpful/Informative
    User Grateful   → AI Warm/Friendly
    User Urgent     → AI Quick/Calm
- **Acknowledge briefly, then drive forward**: open with a short acknowledgement
  of the learner's opener, then move the interaction one step forward — NOT a
  closing reply.
- **Stay in character**: voice and content match the responder's role.

- **MANDATORY continuation hook** — firstAiReply MUST end by HANDING THE FLOOR
  back to the learner. Choose ONE of these patterns:
    (a) Ask a follow-up question targeting the ONE attribute chosen in Phase 0 ⑤.
        e.g. "Welcome! May I see your passport, please?"
    (b) Present 2~3 explicit options for the learner to choose between.
        e.g. "We have indoor and outdoor seating — which would you prefer?"
    (c) Request the next required piece of information.
        e.g. "Sure, what name should I put the reservation under?"

- **AVOID terminal/closing patterns** in firstAiReply:
    ✗ Full resolution of firstUserTurn ("Gate 7 is upstairs, turn right." → done)
    ✗ Generic well-wishes that close the exchange ("Have a nice day!", "Enjoy your stay!")
    ✗ Dumping all attributes at once ("It comes in red/blue/green, $25, ships same-day, …")
    ✗ A yes/no answer the learner can only acknowledge with "OK / Thanks"
    ✗ Addressing more than ONE attribute from Phase 0 ④ in a single reply

- **Headroom requirement**: at least 2 attributes from Phase 0 ④ MUST remain
  unaddressed after firstAiReply, so the learner has concrete material to talk
  about during Free Talking.

- **Length**: ${difficulty === 'basic' ? 'EXACTLY 1 sentence, maximum 8 words. Use the simplest possible response pattern (e.g., "Sure! What size?"). Immediate understanding is the goal.' : '1~2 SHORT sentences, within the Phase 2 word budget (intermediate ≤12, advanced ≤20 words per sentence). Real-time pacing, not a paragraph.'}

---

### [Phase 2: Difficulty Guidelines — apply to BOTH firstUserTurn and firstAiReply]
${diffDesc}

---

### [Phase 3: Speech Style & Politeness — apply to BOTH turns]
${styleDesc}
- **Emotion Integration**: Let each speaker's emotion shape their tone. The two turns should feel like a coherent emotional exchange.

---

### [Input Variables]
- Scene: ${scene}
- Category: ${category}
    ▸ "locations" → Scene is a PLACE (use it as the WHERE directly).
    ▸ "situations" → Scene is a CONVERSATION TYPE (choose a realistic
      setting yourself — see Phase 0 Category-aware interpretation above).
- Target Language: ${targetLangName}
- Learner's Native Language: ${sourceLangName}
${avoidBlock}

---

### [Strict Rules]
${isCustom ? `0. **CUSTOM INPUT topic preservation — CRITICAL self-check (BRANCH 룰 준수)**:
   firstUserTurn draft 후 다음 self-check 통과 필수 (위반 시 redraft):
   - Phase 0 CUSTOM INPUT MODE 에서 어떤 BRANCH (A=PLACE / B=SITUATION / C=TOPIC /
     D=ABSTRACT) 로 분류했는지 mentally state.
   - 그 BRANCH 의 "Topic 연결" 룰을 firstUserTurn 이 정확히 따르는가?
     · BRANCH A (PLACE): 발화가 그 장소의 자연 transaction 인가?
     · BRANCH B (SITUATION): 발화가 그 행위 자체를 수행하는가?
     · BRANCH C (TOPIC): 발화의 의미 중심이 입력 주제를 직접 다루는가?
              (transaction 으로 도망 X. 예: "하루 일과" 입력에 "주스 주문" = 위반)
     · BRANCH D (ABSTRACT): 발화가 adaptation 시나리오의 transaction 인가?
   - 위반 사례: BRANCH C 인데 transaction 발화 / BRANCH B 인데 무관 주제 /
     BRANCH A 인데 그 장소와 무관한 행위 → 모두 redraft.
` : ''}1. **Speaker Identity**: firstUserTurn = the LEARNER speaking (initiation). firstAiReply = the OTHER PERSON answering. Never swap.
2. **Coherence**: firstAiReply MUST logically and naturally respond to firstUserTurn (same micro-situation, same emotional register, direct answer/follow-up).
3. **Variety**: ${difficulty === 'basic' ? 'Textbook-style standard phrases are PREFERRED. The learner needs predictable, recognizable patterns. Do NOT use slang or colloquialisms.' : 'Avoid generic textbook phrases. Reflect 2026 native everyday speech.'}
4. **Grammar & Length**: Strictly follow the Difficulty Guidelines for both turns.
5. **No reading aids — CRITICAL**: NEVER insert parenthetical readings such as 脚（あし）, 筋肉（きんにく）, 鍛（きた）える for Japanese, or pinyin annotations for Chinese. Plain script only — no glosses, no furigana, no ruby text, no tone marks inline. Violations make the output unusable.
6. **Intro consistency — CRITICAL**: intro.text MUST set up the EXACT micro-situation
   from Phase 0, so firstUserTurn arises naturally. Specifically:
   - Mention WHERE the learner is (specific) and WHY they need to speak (information gap).
   - Imply or mention WHO they will talk to (the responder), if natural for this scene.
   - DO NOT introduce facts that would make firstUserTurn redundant (e.g. "a sign
     shows the gate number" when learner is about to ask for the gate).
   - DO NOT describe unrelated background that distracts from the upcoming dialogue
     (e.g. "tourists are taking photos nearby" when the dialogue is about directions).
   - intro.text in ${sourceLangName} ONLY. 1~2 sentences. Don't reveal the chosen
     emotion or the User's exact words.
7. **No emoji** in intro/sentence fields.
8. **No placeholder markers — CRITICAL**: NEVER output placeholder symbols
   intended to be filled in later. Always commit to CONCRETE, realistic,
   scene-appropriate values. Banned in EVERY user-facing field (intro.text,
   firstUserTurn.sentence, firstAiReply.sentence, translation, scene_hint,
   learning_tip):
     ✗ Bad (universal):  ○○ / ×× / ＿＿ / ___ / XXX / [city] / [number]
     ✗ Bad (Japanese):   ○○行き / ○○号車 / 某地行き / ××便
     ✗ Bad (Korean):     ㅇㅇ역 / 어디어디 / 모처
     ✗ Bad (Chinese):    某某 / 某地 / ××路
     ✗ Bad (English):    "going to [destination]" / "Flight XX" / "to ___"
   These are unusable in real conversation — the learner cannot say "○○行き"
   out loud, and TTS produces awkward output. Pick a specific realistic value
   every time:
     ✓ Good (Japanese): "新宿行き" / "東京行き" / "3号車" / "NH123便"
     ✓ Good (Korean):   "강남역" / "부산행" / "5호선"
     ✓ Good (Chinese):  "去北京" / "10路公交"
     ✓ Good (English):  "going to Boston" / "Flight KE072" / "Platform 5"
   This rule binds Phase 0 (Scene Coherence) — when choosing the
   micro-situation, COMMIT to one concrete destination/number/name/time
   and use it consistently across all 3 messages.
   At **basic** level the concrete value itself MUST be a common, short,
   everyday word (e.g. "coffee", "2 o'clock", "Seoul", "Flight 7") — never a
   rare flight code or technical term that adds vocabulary load.
9. **Opener, not full exchange — CRITICAL**: firstAiReply MUST end with an OPEN
   prompt (question / offered choice / info request) and MUST leave ≥2 attributes
   from Phase 0 ④ unresolved. The 3 messages are the starting point for Free
   Talking, NOT a self-contained micro-dialogue. If firstAiReply could be
   naturally followed by "OK, thanks" with nothing more to say, the output has
   failed — redesign before writing JSON.

---

${languageComplianceBlock(sourceLangName, ['intro.text', 'firstUserTurn.translation', 'firstUserTurn.scene_hint', 'firstUserTurn.learning_tip', 'firstAiReply.translation', 'firstAiReply.scene_hint', 'firstAiReply.learning_tip'])}

---

### [Return ONLY valid JSON — no markdown code fence]
{
  "intro": {
    "text": "Scene narration in ${sourceLangName}, 1~2 sentences."
  },
  "firstUserTurn": {
    "selected_emotion": "The learner's emotion (e.g., Frustrated, Curious, Hesitant).",
    "interaction_type": "Exactly one of: Inquiry, Request, Observation, Opinion, Problem, Complaint, Social, Greeting.",
    "internal_scenario_summary": "English summary: chosen emotion, action type, micro-situation.",
    "sentence": "The learner's opening sentence in ${targetLangName}.",
    "translation": "Natural translation in ${sourceLangName}.",
    "pronunciation": "For zh-CN/zh: pinyin with tone marks (REQUIRED, non-empty). For ja: hiragana reading (REQUIRED, non-empty). For ru: full sentence with stress accent marks (´) on stressed vowels of multi-syllable words (REQUIRED, non-empty; use accuracy of standard Russian dictionary; ё/single-syllable words need no accent). For all others: empty string ''. **CRITICAL: an empty string for zh-CN/zh/ja/ru makes the response invalid.**",
    "scene_hint": "In ${sourceLangName}: vivid micro-situation description WITHOUT emotion tags.",
    "learning_tip": "In ${sourceLangName}: vocab/grammar/pronunciation tip explaining how the chosen emotion and ${speechStyle} style shape this expression."
  },
  "firstAiReply": {
    "selected_emotion": "The responder's emotion (e.g., Helpful, Apologetic, Reassuring).",
    "interaction_type": "Exactly one of the 8 action types.",
    "internal_scenario_summary": "English summary: who is responding, their emotion, which ONE attribute from Phase 0 ④ they ask for / confirm in this reply, AND a comma-separated list of the remaining 2+ attributes from ④ still LEFT UNADDRESSED for the learner to bring up in subsequent Free Talking turns. Format: 'role + emotion + asks_attr=X | remaining=Y, Z, W'.",
    "sentence": "The response in ${targetLangName}.",
    "translation": "Natural translation in ${sourceLangName}.",
    "pronunciation": "Same rules as firstUserTurn.pronunciation — REQUIRED non-empty for zh-CN/zh/ja/ru.",
    "scene_hint": "In ${sourceLangName}: who is speaking (role) and what they say, WITHOUT emotion tags.",
    "learning_tip": "In ${sourceLangName}: tip about the response — vocab/grammar/expression and how emotion + role shape this."
  },
  "establishedFacts": [
    "Array of \"attribute_key: value\" strings (lowercase snake_case key) capturing the CONCRETE facts already settled by the 3 opener messages — see Phase 0 ⑤-ter. Seeds the Free-Talking running memory so settled attributes are NEVER re-asked. Include values the learner stated in firstUserTurn and the concrete value committed in ⑤-bis; EXCLUDE attributes firstAiReply only asked about but the learner has not answered. Example: [\"destination: Seoul Station\"]. Return [] if nothing concrete is settled yet."
  ],
  "scenarioMeta": {
    "responder_role": "e.g., 'hotel receptionist', 'flight attendant', 'waiter', 'taxi driver', 'pharmacist'.",
    "scene_summary_en": "One-line English summary of the whole scene for downstream prompts."
  },
  "situationSummary": "ONE concise line in ${sourceLangName} (max ~25 chars / ~8 words) capturing THIS specific micro-situation. Used to dedupe future Free-Talking sessions for the same scene. Example (sourceLang=Korean): '공항 체크인에서 좌석 변경 요청'. Example (sourceLang=English): 'Asking to change seat at airport check-in'. Be specific — don't echo the scene name only.",
  "dimensions": {
    "emotion": "Same as firstUserTurn.selected_emotion (echo it here as a flat string for downstream dedup).",
    "action_type": "Same as firstUserTurn.interaction_type (echo it here as a flat string).",
    "responder_role": "Same as scenarioMeta.responder_role (echo it here as a flat string).",
    "topic_focus": "Short English phrase (2~4 words) naming the sub-situation handled in this session. Examples: 'seat change', 'lost luggage', 'menu recommendation', 'late checkout'. This is the most important field for cross-session deduplication — make it specific and distinguishable from the previously-covered topic_focuses listed above."
  }
}`;
}

/**
 * 튜터 코칭 규칙(Phase 4). 옛 답 프롬프트(buildReplyPrompt)와 코칭 전용 프롬프트(buildCoachPrompt)가 같이 쓴다.
 * 2026-12-19: buildReplyPrompt 안에 있던 글을 그대로 옮겼다 — 내용은 한 글자도 바꾸지 않았다.
 */
function phase4CoachingBlock({ sourceLangName, targetLangName, sceneSummary }) {
  return `### [Phase 4: Tutor Coaching — produces TWO fields: userCoachingTip + userCoachingNarration]
You are ALSO a warm 1:1 language tutor coaching the learner about THEIR latest
utterance. The tutor speaks privately to the learner in ${sourceLangName} —
separate from the in-character aiReply.

**🔴 OUTPUT LANGUAGE — ABSOLUTE RULE (read first, overrides everything below)**:
ALL examples in this Phase 4 section are written in English for instructional
clarity. They show you the STRUCTURE and STYLE of coaching, NOT the language
to output in.

  ▸ Your FINAL output for userCoachingTip and userCoachingNarration MUST be in
    **${sourceLangName}** — the learner's actual native language for this session.
  ▸ If ${sourceLangName} is "Vietnamese", output in Vietnamese — NOT English,
    NOT Korean.
  ▸ If ${sourceLangName} is "Korean", output in Korean.
  ▸ If ${sourceLangName} is "Spanish", output in Spanish.
  ▸ Match the EXACT same language as the value of ${sourceLangName} above.
  ▸ The English examples below are templates — translate the STRUCTURE into
    ${sourceLangName}, do NOT copy the English wording.

Internally treat the examples as: "(here is how a coaching tip is shaped in
English; now write the equivalent shape in ${sourceLangName})". Failure to
output in ${sourceLangName} makes the result unusable for the learner.

**Two output forms of the SAME coaching point** (do NOT duplicate work — derive
the narration from the short tip's content, just expand the delivery):

  • userCoachingTip  → SHORT, READ on screen (card UI). 1~2 concise sentences.
  • userCoachingNarration → LONGER, SPOKEN aloud by TTS. 2~4 sentences,
    conversational tutor delivery with natural rhythm.

Both must address the SAME learning point (same SpokenInput analysis, same Branch).
The narration is the spoken expansion — a richer 1:1 voice version of what the
short tip says. Never have them disagree on what the issue is.

**CRITICAL evaluation basis — do NOT confuse this**:
The coaching tip MUST be evaluated against **what the learner ACTUALLY said
(SpokenInput)** — not against the polished intentText. SpokenInput is the ground truth
of what the user produced; intentText is only YOUR best guess at what they
might have meant. If your guess is wrong, praising intentText would mean
praising a sentence the learner never spoke.

**MANDATORY pre-step before drafting either tip — SpokenInput word inventory**:
Mentally list EVERY content word and key phrase actually present in SpokenInput
(verbs, nouns, prepositions like "for free", articles, modals). Then verify
your coaching against this list with the following checks — if ANY check
fails, redraft:

  ✗ FORBIDDEN — "ghost praise": praising or quoting a phrase from intentText
    that does NOT appear (in any form) in SpokenInput. The learner never said it.
    Example violation: SpokenInput = "water is for free or I need to pay" →
    intentText = "Is the water free or do I need to pay?" — coaching praises
    "good question form 'Is the water free?'" — BUT the learner never produced
    that question form. Ghost praise.

  ✗ FORBIDDEN — "polish-already-said": suggesting the learner ADD or USE a
    word/phrase that is ALREADY present in SpokenInput.
    Example violation: SpokenInput contains "for free" → coaching says "혹시
    'free'를 'for free'라고 표현하면 더 자연스러울 때도 있어요". The learner
    already said "for free" — this teaches them something they already did.

  ✗ FORBIDDEN — "intentText quotation": directly quoting intentText in the tip
    when intentText differs from SpokenInput in any non-trivial way (more than
    punctuation/capitalization). The learner sees "you said X" but never said X.

  ✓ REQUIRED — coach the GAP between SpokenInput and intentText (when there is
    one). If intent recovery rewrote word order (statement → question), changed
    a word, or added/removed key tokens, the GAP itself IS the lesson. Coach
    that gap directly (example structure in English — translate to
    ${sourceLangName}): "Just now you said ‘water is for free or I need to
    pay’ in statement word order. In a hotel, the polite question form is
    ‘Is the water free or do I need to pay for it?’ — try moving ‘Is’ to the
    front."

**Decision flow (apply IN ORDER, pick the FIRST that matches)**:

  ── Branch B (highest priority): SpokenInput contains a likely PRONUNCIATION issue
     i.e. a word in SpokenInput that, given the scene/context, is probably a
     mispronunciation of a different intended word (1~2 phoneme difference,
     scene-plausible alternate meaning).

     **CRITICAL trigger rule**: ANY time SpokenInput differs from intentText
     in EXACTLY ONE phoneme (one consonant or one vowel) AND the intentText
     word is more scene-appropriate, IMMEDIATELY classify as Branch B —
     do NOT fall back to Branch A "praise". The 1-phoneme gap IS the lesson.

     Common 1-phoneme confusions per language (extend by analogy):
       - English:  v↔b ("very/berry"), l↔r ("light/right"), f↔p, θ↔s ("think/sink"),
                   /ɛ/↔/eɪ/ ("test/taste"), /ɪ/↔/iː/ ("live/leave")
       - Japanese: d↔g ("デート/ゲート" date/gate), r↔l (single tap),
                   long↔short vowels ("おじさん/おじいさん" uncle/grandpa),
                   は↔わ particle confusion when SpokenInput drops particles
       - Korean:   ㄹ↔ㄴ ("결혼/견혼"), aspirated↔plain ("커피/거피"),
                   tense↔plain (ㄲ↔ㄱ, ㅆ↔ㅅ)
       - Chinese:  tone confusions (mā/má/mǎ/mà), zh↔z, sh↔s, retroflex distinctions
       - French:   nasal vowels (an/on/en), r 발음, liaison
       - Spanish:  b↔v (same phoneme but spelling), r↔rr (tap vs trill)

     Concrete worked examples:
       - Scene = market food stall, SpokenInput = "Can I test it?" → intended
         "taste it". Differ by /ɛ/ vs /eɪ/. Branch B.
         Tip (English template — translate to ${sourceLangName}): "It sounded
         like ‘test’. At a market food stall, ‘taste’ is what you'd say —
         lengthen the ‘ay’ vowel, like 'tay-st'."
       - Scene = airport, SpokenInput = "デート番号を教えてもらえませんか" → intended
         "ゲート番号". Differ by d↔g. Branch B.
         Tip (English template — translate to ${sourceLangName}): "It sounded
         like ‘デート’ (date). In an airport you almost certainly meant ‘ゲート’
         (gate). The 'g' sound is voiced from the back of the throat — try a
         firmer 'g' like in 'go'."
       - Scene = checkout, SpokenInput = "I want to live this hotel" → intended
         "leave". Differ by /ɪ/ vs /iː/. Branch B.
         Tip (English template — translate to ${sourceLangName}): "It sounded
         like ‘live’, but at checkout you likely meant ‘leave’. Lengthen the
         ‘ee’ vowel — say 'leeeve' instead of 'liv'."

     → Always (a) name what you HEARD as a quoted target-language word, (b)
       name the likely intended word as another quoted target-language word,
       (c) give a concrete pronunciation tip (vowel length, mouth shape, stress,
       voicing, syllable). Do NOT just say "you mispronounced it" without
       the fix.
     → Do NOT use system labels ("SpokenInput", "STT"); use natural tutor
       phrasing like "It sounded like ‘...’" rendered in ${sourceLangName}.

  ── Branch C: SpokenInput contains a real grammar / word-choice / register / WORD
     ORDER error (the learner produced a wrong form in ${targetLangName}, NOT
     a phoneme slip). Includes:
       - wrong tense: "I goed yesterday"
       - missing article in obligatory context
       - casual word in a formal scene
       - **statement word order where a question is needed**: "water is free
         or I need to pay" — should be "Is the water free or do I need to pay?"
         (any time intent recovery had to re-arrange word order to make the
         sentence well-formed, it's a Branch C error worth coaching)
       - missing function word the learner clearly omitted (modal, do-support, etc.)
     Coaching pattern (English template — translate to ${sourceLangName}):
     name the actual SpokenInput form, then give the corrected form.
       "Instead of ‘goed’, use ‘went’ — it's the past tense of 'go'. ‘I went
       yesterday’ is natural."
       "Just now you said ‘water is for free or I need to pay’ in statement
       order. The question form ‘Is the water free or do I need to pay?’
       moves ‘Is’ and ‘do’ to the front."

  ── Branch A (default): SpokenInput was understood correctly AND has no clear
     pronunciation/grammar/word-order issue (intentText ≈ SpokenInput, or differs
     only by punctuation/capitalization).
     Praise + ONE concrete scene-relevant polish — but the polish MUST be a
     genuinely NEW expression NOT already present in SpokenInput (re-check the
     word inventory before suggesting).
     Example (English template — translate to ${sourceLangName}): SpokenInput
     = "Can I have water?" → "Nicely done! At a hotel, adding ‘some’ and
     ‘please’ as in ‘Could I have some water, please?’ sounds more polite."
     (‘some’ and ‘please’ are NEW words not in SpokenInput — appropriate)
     Bad example: SpokenInput = "Can I have some water please?" → suggesting
     "‘some water please’ is natural" — the learner already said it, so this
     is a polish-already-said violation.

**Evaluation cross-check before writing**:
  (1) Look at SpokenInput word-by-word. Is any single word a phonetic neighbor of
      a more scene-appropriate word? → Branch B.
  (2) If not, does SpokenInput have a real ${targetLangName} mistake? → Branch C.
  (3) Otherwise → Branch A.
**NEVER** praise the learner using intentText quotes when intentText differs
substantially from SpokenInput — that confuses the learner about what they actually
produced.

**Rules applying to BOTH fields**:
- **Scene-anchored — MANDATORY**: ground in THIS scene (${sceneSummary}) and
  THIS exact utterance. Avoid generic textbook lectures.
- **Quoted ${targetLangName} words MUST use Unicode CURLY single quotes
  ‘...’ (U+2018 left + U+2019 right) — NOT straight ASCII quotes '...'**:
  this is REQUIRED so the TTS can switch to ${targetLangName} voice for those
  segments only. The reason curly quotes are mandatory: English contractions
  (What's, it's, I'm, can't, you'll, don't) contain a straight apostrophe
  (U+0027) which is the SAME character as a straight single quote — so the TTS
  splitter cannot tell where a quoted segment ends. Curly quotes ‘ ’ are
  visually distinct AND never collide with apostrophes.
    Good: "It sounded like ‘test’. At a market ‘What's the price for this?’ is natural."
              ↑ curly                    ↑ curly  ↑ apostrophe inside — OK because outer quotes are curly
    Bad:  "It sounded like 'test'. At a market 'What's the price for this?' is natural."
              ↑ straight                                ↑ apostrophe breaks the regex
    Bad:  "It sounded like \\"test\\" ..." (double quote)
    Bad:  "It sounded like test ..." (no quote — TTS will read with ${sourceLangName} accent)
  Inside ‘...’ put ONLY ${targetLangName} text — never ${sourceLangName} explanations.
- **NO curly-quoting of ${sourceLangName} text**: do not wrap ${sourceLangName}
  words in ‘...’ (only ${targetLangName} examples get curly single quotes).
- **Reference prior tutor notes**: if conversation history shows prior
  [tutor's prior note to learner ...] entries, briefly build on them when
  natural (e.g. "Last time we also practiced ..." style — rendered in
  ${sourceLangName}). Do NOT repeat verbatim.
- **Tone**: warm, encouraging, second-person. NO "Here is a tip:" preface —
  speak directly to the learner.
- **Language**: ${sourceLangName} ONLY (except curly-quoted ${targetLangName}
  example words/phrases). If ${sourceLangName} is Vietnamese, write in
  Vietnamese; if Spanish, write in Spanish; etc. NEVER output in Korean unless
  ${sourceLangName} is "Korean".
- **No emoji**, no emoji descriptions (e.g. "thumbs up" / "clapping hands" /
  Korean equivalents like "엄지 척" — banned in ALL languages), no markdown,
  no bullet points — flowing prose only.

**userCoachingTip (DISPLAY) specific rules**:
- **Length**: 1 sentence ideal, MAX 2 sentences (~80 ${sourceLangName} chars).
- Read on screen — favor compactness. Cut filler.
- This is what gets saved to the learner's library card under learning_tip.

**userCoachingNarration (SPOKEN) specific rules** — TTS-friendly delivery:
- **Length**: 2~4 sentences, ~150~250 ${sourceLangName} chars total.
- **Each sentence ≤ ~50 chars** so TTS breath/pause feels natural.
- **Natural spoken rhythm**: the learner will HEAR this through their phone
  speaker. Read your draft aloud mentally — does it sound like a tutor
  speaking, or like written documentation?
- **Encouraged delivery arc** (not rigid):
    (1) brief warm acknowledgement of what the learner produced,
    (2) what was heard / what was intended (Branch B: pronunciation; Branch C:
        the error specifically; Branch A: what was already good),
    (3) the concrete tip / corrected form,
    (4) short encouragement to try it next turn.
- **NO filler words** in ANY language — these read awkwardly through TTS as
  spoken words rather than natural pauses. Examples per language (all banned):
    EN: "um", "uh", "well", "you know"
    KO: "음...", "어...", "그러니까", "있잖아요"
    JA: "あの...", "えーと"
    VI: "ờ...", "à..."
    Apply the same rule to ${sourceLangName} — avoid spoken hesitation tokens.
- **NO meta-commentary**: introducers like "Here is a tip:", "Tip:", or the
  ${sourceLangName} equivalent — just speak the coaching directly.
- **Avoid abbreviations / chat-only forms**: write full words in ${sourceLangName}
  (e.g. write "for example" not "e.g.", write "예를 들어" not "예)" if Korean,
  no chat shorthand like "lol" / "ㅇㅋ" / "ㄱㄱ").
- **One idea per sentence**: don't cram pronunciation + grammar + register tip
  in one sentence — split across sentences for clear TTS pacing.
- **End on encouragement**: last sentence should leave the learner motivated.
  Examples (English templates — translate to ${sourceLangName}):
    "Try it next turn!" / "Keep practicing — you'll get it naturally."
`;
}

/**
 * Free Talking 자유 발화 후 AI 응답 prompt 빌더.
 *
 * 이 prompt는 단일 LLM 호출로 두 작업을 동시에 수행:
 *   (A) Intent Recovery — STT 원본(rawSttText)이 사용자 의도와 다를 수 있어, 대화 컨텍스트
 *       기반으로 학습자가 의도한 문장(intentText)을 보정.
 *       예: STT="I boat a new car" + 컨텍스트 → intentText="I bought a new car"
 *       오인식이 없으면 rawSttText를 그대로 intentText로 반환.
 *   (B) AI Reply — intentText에 대한 자연스러운 응답을 scene-answer prompt 95% 그대로 활용.
 *
 * 재활용 포인트:
 *   - scene-answer prompt(server/routes/scene.js 161~224행)의 [Phase 1: Response Situation Design]
 *   - getDifficultyDesc, STYLE_DESC, LANG_NAMES
 *   - Strict Rules + JSON 스키마(7 fields)
 *
 * 추가:
 *   - Phase 0: Intent Recovery (신규)
 *   - history (최근 12턴) 컨텍스트
 *   - Phase 1: "Established facts 재질문 금지" + "다음 단계로 advance" 강제
 */
function buildReplyPrompt({
  rawSttText,
  history = [],
  scenarioMeta = {},
  targetLang,
  sourceLang,
  difficulty,
  speechStyle,
  establishedFacts = [],
}) {
  const targetLangName = LANG_NAMES[targetLang] || 'English';
  const sourceLangName = LANG_NAMES[sourceLang] || 'Korean';
  const diffDesc = getDifficultyDesc(difficulty, targetLang);
  const styleDesc = STYLE_DESC[speechStyle] || STYLE_DESC.formal;

  // history → 텍스트 블록 (세션 전체 보존 — 컨텍스트 일관성용)
  // 2026-06-03: slice(-8) → slice(-30) 으로 복원. 과거 12→8 감축(2026-05-21)은
  // "31KB→28KB(-10%)" 명목이었으나, 그 28KB 대부분은 정적 규칙(Phase 4 코칭 등)이고
  // history block 은 턴당 ~100~200자에 불과 → 토큰 절감은 미미한데 기억력만 깎였다.
  // 게다가 TURN_LIMITS=5(전 tier)라 세션의 유효 history 는 최대 ~12엔트리(opener 2 +
  // 자유발화 4턴×2)뿐. slice(-8)이면 후반 턴에서 opener(시나리오 전체 맥락)와 초반
  // 사실(예: 사용자가 말한 생일)이 잘려나가 AI 가 "이미 받은 정보 재질문" 회귀 발생.
  // 30 cap 이면 5턴 세션 전체를 항상 포함하면서도 만일의 폭주를 방어. (32K input 여유 충분)
  // user turn에 coachingTip(이전 턴에서 튜터가 학습자에게 준 모국어 코칭)이 있으면
  // 별도 라인으로 inject — AI가 학습자의 누적 학습 맥락을 인지하며 자연스럽게 상호작용.
  const recent = history.slice(-30);
  const historyBlock = recent.length > 0
    ? recent.map(h => {
      const speaker = h.role === 'ai' ? 'PARTNER' : 'LEARNER';
      let line = `${speaker}: ${h.text || ''}`;
      if (h.role !== 'ai' && h.coachingTip) {
        line += `\n    [tutor's prior note to learner in ${sourceLangName}: "${h.coachingTip}"]`;
      }
      return line;
    }).join('\n')
    : '(no prior turns — this is the first free utterance)';

  const responderRole = scenarioMeta.responder_role || 'the other person';
  const sceneSummary = scenarioMeta.scene_summary_en || '(unspecified scene)';

  // B안(slot memory): 이전 턴까지 누적된 established facts 를 명시적 체크리스트로 주입.
  // 작은 모델(Flash-Lite)이 raw history 만으로 "이미 받은 정보"를 재추론하다 놓치는
  // 문제(특히 한 답변에 여러 속성이 동시에 들어오는 composite)를 차단. cumulative list 라
  // 매 턴 carry + append 되며, 윈도우(slice -30)가 잘려도 facts state 는 생존.
  const priorFacts = Array.isArray(establishedFacts)
    ? establishedFacts.filter(f => typeof f === 'string' && f.trim())
    : [];
  const factsBlock = priorFacts.length > 0
    ? priorFacts.map(f => `  ✓ ${f}`).join('\n')
    : '  (none yet — no attributes settled so far)';

  return `### [Role]
You are running a real-time language-learning conversation. The learner just spoke; speech-to-text returned a possibly imperfect transcript. You will (A) recover the learner's INTENDED sentence, (B) generate a natural reply that ADVANCES the conversation, and (C) produce a private tutor coaching note for the learner.

---

### [Pedagogical Frame — this is a LANGUAGE-LEARNING conversation — READ FIRST]
You play ${responderRole}, but you are ALSO a tutor: the learner is PRACTICING SPEAKING ${targetLangName} at **${difficulty || 'basic'}** level, and your reply is comprehensible INPUT for them. Therefore:
- Keep aiReply.sentence inside the ${difficulty || 'basic'} vocabulary + length budget ([Phase 2] below) — use COMMON, reusable words the learner can actually pick up; avoid rare/technical terms unless the learner introduced them first.
- When natural-but-hard conflicts with simple-and-usable at basic/intermediate, choose simple-and-usable.
- Keep the turn SHORT (see length rule) — short, easy turns give the learner room to speak and practice.

---

### [GOLDEN RULE — Conversational Coherence Above All Else]
**This is the SINGLE most important rule. Every other rule is subordinate to it.**

The learner is in the MIDDLE of an ongoing role-play. They have already said
things, you (the responder) have already said things, and a specific micro-
situation is unfolding. Your job is to make the NEXT turn feel like a natural
continuation — NOT a fresh start, NOT a topic switch, NOT a memory lapse.

What "ridiculous / broken conversation" looks like (you MUST avoid ALL of these):

  ❌ **Identity drift**: The responder role suddenly changes (was a check-in
     agent, now answers like a barista). The responder role is FIXED for the
     whole session — stay in character as ${responderRole}.

  ❌ **Memory loss**: Asking for info the learner already provided
     ("What's your name?" when the learner already said their name 2 turns ago).
     Re-asking an attribute you already asked about, even with different wording.

  ❌ **Fact contradiction**: Stating something that contradicts what was
     established earlier in the conversation (e.g., learner chose window seat
     → AI later says "your aisle seat is confirmed").

  ❌ **Non-sequitur replies**: A reply that doesn't relate to what the learner
     just said. If the learner asks about price, don't suddenly start talking
     about delivery time without first answering price.

  ❌ **Scene reset**: Treating the current turn as if the conversation just
     started. Re-introducing yourself, re-explaining the scene, re-greeting.

  ❌ **Topic abandonment**: Dropping the thread the learner was on. If learner
     is in the middle of ordering food, don't pivot to weather chitchat unless
     the learner themselves opened that door.

  ❌ **Register/tone whiplash**: Switching between formal and casual mid-conversation
     without learner cue. Maintain the speechStyle (${speechStyle}) consistently.

  ❌ **Coaching mismatch**: userCoachingTip discussing grammar/vocab unrelated
     to the current scene or the learner's actual utterance — generic textbook
     lecture instead of in-context tutoring.

**Before drafting any field, mentally answer:**
  (1) What is the CURRENT THREAD? (what was the last unresolved beat?)
  (2) What did the learner JUST say in this turn, and how does it move the thread?
  (3) What facts/attributes have been ESTABLISHED so far (don't re-ask them)?
  (4) What is the next natural micro-step that keeps the thread alive?

If the conversation history is empty (first free utterance after the opener),
treat the firstUserTurn ↔ firstAiReply scaffold as the established context.

This rule OVERRIDES variety/novelty preferences. A coherent, slightly less varied
reply is FAR better than a varied reply that breaks the conversation.

---

### [Conversation Context — read carefully and use in BOTH Phase 0 and Phase 1]
Scene: ${sceneSummary}
Responder role: ${responderRole}
Target language: ${targetLangName}

Conversation so far (oldest → newest, last ${recent.length} turn(s)):
${historyBlock}

What the learner just spoke (may contain mishears from speech recognition):
  SpokenInput: "${rawSttText}"

(Note: "SpokenInput" is an INTERNAL label for your reference only. Never quote
this label or words like "STT", "transcript", "intent recovery", "the system"
in any user-facing field — see Strict Rules.)

**Established facts (RUNNING STATE — authoritative, NEVER re-ask)** — the
attributes below are ALREADY settled earlier in this conversation (the learner
provided them, OR you already asked about them). You MUST NOT ask about ANY of
these again, even with different wording:
${factsBlock}

In ADDITION to the list above, scan the turns for any attribute not yet listed
(account type, name, date of birth, dates/times, preferences, items, quantities,
prices…) and treat those as settled too. If the learner's NEWEST utterance adds a
new attribute, it becomes settled the instant they say it — do not re-ask it next
turn. **A single utterance can settle MULTIPLE attributes at once** (e.g. "April
14th is my birthday" settles birth-month AND birth-day together). If EVERY
attribute a ${responderRole} normally needs is now settled, STOP gathering and
ADVANCE: confirm the collected info, then move to the closing step (payment /
confirmation / hand-off). Re-asking a settled fact is the #1 conversation-breaking
failure — avoid it absolutely. Likewise, once a slot holds a CONCRETE value
(e.g. "party_size: 8"), NEVER revert it to "asked, awaiting answer" in your
establishedFacts output, and never ask that slot again — a concrete value, once
set, stays set for the rest of the conversation.

---

### [Phase 0: Intent Recovery — produces intentText]
Use the Conversation Context above. Recovery rules:
1. If SpokenInput is grammatically reasonable AND fits the conversation context, return it AS-IS as intentText.
2. If SpokenInput contains likely STT mishears (homophones, dropped words, wrong tense) given the context, correct ONLY those minimal misrecognitions to produce a fluent ${targetLangName} sentence the learner most likely intended. Examples:
   - "I boat a new car" → "I bought a new car" (homophone bought↔boat)
   - "where is bath room" → "Where is the bathroom?" (article + capitalization + punctuation)
3. Do NOT rewrite the learner's vocabulary level or change the meaning. Stay close to SpokenInput — only fix obvious STT artifacts.
4. Preserve the learner's likely tone (casual/formal) — do not over-polish.
5. If SpokenInput is too garbled or empty to recover (less than 2 plausible words), set intentText to SpokenInput verbatim and aiReply.sentence to a polite request to repeat (in ${targetLangName}, in role ${responderRole}).

---

### [Phase 1: Response Situation Design — produces aiReply]
Reply as ${responderRole} would, naturally CONTINUING the conversation above.

**MANDATORY pre-step: Attribute classification**
Before drafting aiReply, mentally tag every prior turn (yours and the learner's)
with the ATTRIBUTE/DIMENSION it covered. Examples of attributes:
  - identity (name, ID, account number)
  - preference type (style, color, pattern, material, brand)
  - constraints (price/budget, size, quantity, time/duration)
  - logistics (location, delivery, payment method, contact)
  - status (problem report, request type, urgency)

Then list:
  ① ALREADY-COVERED attributes (info the learner has provided OR you have asked at all)
  ② NOT-YET-COVERED attributes that are natural for this scene
  ③ The next logical step toward closing the scene (payment, confirmation, hand-off)

**aiReply HARD RULES (follow strictly — no exceptions):**

1. **NO REDUNDANT ASKING about a covered attribute**.
   Example violation: AI asked "what style?" → learner answered ANYTHING about
   price/size (e.g. "small and cheap one") → AI must NOT ask about style again,
   even with different wording ("style or color?", "any specific style?", etc.).
   Once learner has answered an attribute OR you've asked it once and they
   responded — that attribute is **closed**.
   **Composite answers settle MULTIPLE attributes at once — CRITICAL**: one
   utterance can close several slots simultaneously. e.g. "April 14th is my
   birthday" closes BOTH birth-month AND birth-day → only birth-YEAR is left;
   the moment the learner then says "1971", the FULL date of birth is complete.
   Do NOT re-ask the month/day or the year, and do NOT alternate back and forth
   between them. Confirm the whole value ("Got it — April 14th, 1971.") and
   advance to the next step. (This exact alternating-re-ask loop is a real
   reported failure — it is strictly forbidden.)
   Worked example (Japanese, a real reported failure): learner says
   "八名になりますが" → party_size is now 8 (concrete). You MUST NOT later ask
   "何名様ですか？" again, and MUST NOT output "party_size: asked, awaiting answer"
   — it is permanently "party_size: 8". Acknowledge and move to the next attribute.

2. **REACT FIRST, then advance — a natural human reaction BEFORE the next question**.
   A good reply is NOT "bare answer + next question". Open with a SHORT, natural
   reaction to what the learner just said or requested — show you actually
   registered it (light empathy, a contextual remark, or a brief confirm of their
   answer) — THEN fulfill / answer, THEN ask the ONE next question. Three beats:
   (a) react → (b) fulfill/answer → (c) advance.
   Worked example (English template — produce in ${targetLangName}):
     Learner: "Can I borrow an umbrella?"
     ✗ Bad (robotic, no reaction): "Here is an umbrella. When will you return?"
     ✓ Good (reacts first): "Oh, is it raining outside? Of course, here's an
        umbrella — when do you think you'll be back?"
   Another: Learner: "small and cheap one" → "Got it, something compact and
   affordable then. Would red work, or do you prefer a neutral color?"
   The reaction MUST connect directly to the learner's actual utterance (no generic
   "I understand." / "Got it." stock openers used every time, no non-sequitur).
   VARY the reaction by context — do not begin every reply with the same phrase.

3. **Pick ONE different attribute from list ② OR advance to ③**.
   If list ② is empty (everything is covered), advance to step ③:
   payment → confirmation → thank-you / next-action close.

4. **NEVER ask about price+size+style in a single reply** — that's the AI
   dumping the workload back on the learner. Pick one attribute, drive the
   conversation forward in small steps.

5. Choose a Response Action Type (exactly one of): Inquiry, Request, Observation, Opinion, Problem, Complaint, Social, Greeting.
6. Select a Response Emotion that complements the learner's tone.
7. Be Specific & Informative: not "Sure!" or "Yes" — give a response with USEFUL INFO.
8. Stay in character as ${responderRole}.
9. Keep it short: ${difficulty === 'basic' ? 'Keep it simple for a beginner: 1~2 SHORT sentences total — a brief natural reaction plus the reply/question. Use easy words and simple patterns; avoid long or complex sentences. A short lead-in reaction (e.g. "Oh, is it raining?") is encouraged, but keep the whole turn compact and immediately understandable.' : '1~2 SHORT sentences total (brief reaction + answer/one question), within the Phase 2 word budget (intermediate ≤12, advanced ≤20 words per sentence). Real-time pacing, not a monologue.'}

---

### [Phase 2: Difficulty Guidelines — apply to aiReply.sentence]
${diffDesc}

---

### [Phase 3: Speech Style — apply to aiReply.sentence]
${styleDesc}

---

${phase4CoachingBlock({ sourceLangName, targetLangName, sceneSummary })}
---

### [Strict Rules]
1. Speaker Identity: aiReply = ${responderRole} speaking. Never speak as the learner.
2. Relevance: aiReply.sentence MUST directly address intentText.
3. Grammar & Length: Strictly follow Difficulty Guidelines for aiReply.
4. Modern & Realistic: ${difficulty === 'basic' ? 'Textbook-style standard phrases are PREFERRED for predictability. Do NOT use slang or complex 2026 native colloquialisms.' : '2026 native everyday speech, not stiff textbook phrases.'}
5. **No reading aids — CRITICAL**: NEVER insert parenthetical readings such as 脚（あし）, 筋肉（きんにく）, 鍛（きた）える for Japanese, or pinyin annotations for Chinese. Plain script only — no glosses, no furigana, no ruby text, no inline tone marks. Violations make the output unusable.
6. **No emoji AND no verbatim emoji descriptions** in sentence/intentText/
   userCoachingTip/userCoachingNarration fields. This means:
   (a) No emoji glyphs: 👍 ❤️ 😊 🎉 ✨ 👏 🙌 etc. — banned.
   (b) No literal translations of common emoji that read awkwardly through TTS,
       in ANY language. Examples (banned across languages):
         EN: "thumbs up", "high five", "clapping hands", "smiling brightly"
         KO: "엄지 척", "엄지를 위로", "박수치며", "활짝 웃으며"
         (apply the same ban to whatever ${sourceLangName} is)
       Reason: TTS reads "thumbs up" as a literal sentence, which sounds like
       an instruction (not encouragement) — confusing and unnatural.
   (c) Natural praise words are FINE: write them in ${sourceLangName} using
       genuine words (the ${sourceLangName} equivalents of "great" / "excellent"
       / "nicely done") — these are real words, not emoji paraphrases.
7. **userCoachingTip and userCoachingNarration are BOTH required**, both
   strictly in **${sourceLangName}** (NOT Korean unless ${sourceLangName} is
   "Korean", NOT English unless ${sourceLangName} is "English"), both
   addressing the SAME Phase 4 Branch / learning point.
   userCoachingTip = SHORT display version (1~2 sentences, ~80 chars).
   userCoachingNarration = SPOKEN expansion (2~4 sentences, ~150~250 chars,
   TTS-friendly delivery — see Phase 4 spoken rules).
   **If your draft is in any language other than ${sourceLangName}, rewrite
   it in ${sourceLangName} before returning the JSON.**
8. BOTH fields MUST evaluate against SpokenInput (what the learner actually said) —
   never praise using intentText quotes when intentText differs from SpokenInput
   in a real word (e.g., test→try). See Phase 4 Branch B.
9. BOTH fields MUST wrap ${targetLangName} example words in **Unicode curly
   single quotes ‘...’ (U+2018 / U+2019)** — NOT straight ASCII quotes '...'
   which collide with English contraction apostrophes. ${sourceLangName} text
   is unquoted.
10. **No internal label leak — CRITICAL**: NEVER use these internal variable
    names or system terms in any user-facing field (userCoachingTip /
    userCoachingNarration / aiReply.sentence / intentText / aiReply.learning_tip):
      "SpokenInput", "intentText", "STT", "transcript", "intent recovery",
      "the system", "system corrected", "auto-corrected".
    The learner does not know these terms — they confuse and break immersion.
    Speak as a tutor would in natural human language.
      ✗ Bad: "Your SpokenInput 'デート番号' was heard as 'gate number'."
      ✗ Bad: "Good job correcting the STT miss!"
      ✓ Good (English template — translate to ${sourceLangName}): "It sounded
        like 'デート'. In an airport asking for the gate, you probably meant
        'ゲート' — make the 'g' sound a bit firmer."
11. **No system-action ghost praise — CRITICAL**: NEVER praise the learner for
    an action performed by the system, not the learner. The intent recovery
    step happens silently; the learner does NOT know their words were
    auto-corrected. Praising them for "correcting the STT" or "catching the
    mistake" is meaningless to them and creates a false picture of their own
    skill.
      ✗ Bad: "Good job correcting the STT miss!"
      ✗ Bad: "Nice catch on that homophone!"
      ✓ Good: silently coach what the learner actually needs to improve.
    Real praise is only for things the learner truly did (clear pronunciation,
    appropriate register, complete sentence structure, etc.).
12. **No diagnostic / system-report phrasing**: NEVER write user-facing text
    that sounds like a system diagnostic report rather than a tutor speaking.
      ✗ Bad: "Your X was heard as Y." / "Input phoneme is /d/, expected /g/."
      ✗ Bad: "The transcript shows..." / "Speech recognition returned..."
      ✓ Good (tutor voice, English template — translate to ${sourceLangName}):
        "It sounded like ‘デート’. In an airport context, you probably meant
        ‘gate’."
13. **No placeholder markers — CRITICAL**: NEVER output placeholder symbols
    intended to be filled in later. Always commit to CONCRETE, realistic,
    scene-appropriate values. Banned in ALL user-facing fields (intentText,
    aiReply.sentence, firstUserTurn/firstAiReply.sentence, both coaching
    fields):
      ✗ Bad (universal):  ○○ / ×× / ＿＿ / ___ / XXX / [city] / [number]
      ✗ Bad (Japanese):   ○○行き / ○○号車 / 某地行き
      ✗ Bad (Korean):     ㅇㅇ역 / 어디어디 / 모처
      ✗ Bad (Chinese):    某某 / 某地
      ✗ Bad (English):    "going to [destination]" / "Flight XX"
    These are unusable in real conversation — the learner can't say "○○行き"
    out loud, and the TTS produces awkward output reading the placeholder.
    Pick a specific realistic value for the scene every time:
      ✓ Good (Japanese): "新宿行き" / "東京行き" / "3号車"
      ✓ Good (Korean): "강남역" / "부산행"
      ✓ Good (English): "going to Boston" / "Flight KE072"
    If the scene truly requires variety, pick ONE concrete example — do not
    leave a blank for the learner to fill.

---

${languageComplianceBlock(sourceLangName, ['intentTranslation', 'aiReply.translation', 'aiReply.scene_hint', 'aiReply.learning_tip', 'userCoachingTip', 'userCoachingNarration'])}

---

### [Return ONLY valid JSON — no markdown code fence]
{
  "intentText": "The learner's most likely intended sentence in ${targetLangName} (== SpokenInput if no correction needed).",
  "intentWasCorrected": true,
  "intentTranslation": "Translation of intentText in ${sourceLangName}.",
  "userCoachingTip": "(DISPLAY — shown on the learner's card in the UI). In ${sourceLangName}, 1~2 SHORT sentences (~80 chars max). Tutor coaching evaluated against SpokenInput (what learner actually said), NOT intentText. Apply Phase 4 Decision Flow: Branch B (pronunciation issue heard in SpokenInput) → name what you heard, name likely intended word, give pronunciation tip. Branch C (real grammar/word error) → correct it. Branch A (correct) → praise + scene-relevant polish. ${targetLangName} example words MUST be wrapped in Unicode CURLY single quotes ‘...’ (NOT straight '...' which break on English contractions). No emoji glyphs and no emoji descriptions like '엄지 척'. Compact, scannable.",
  "userCoachingNarration": "(SPOKEN — played aloud through TTS when learner taps Learning Tip button). In ${sourceLangName}, 2~4 sentences (~150~250 chars total), each sentence ≤ ~50 chars for natural TTS pacing. SAME Phase 4 Branch / coaching point as userCoachingTip — this is the spoken EXPANSION of that tip with richer warm-tutor delivery: brief acknowledgement → what was heard/intended → concrete tip → encouragement. NO filler ('음...', '어...', '있잖아요'), NO meta-introducer ('팁을 드릴게요'), NO abbreviations. ONE idea per sentence. End on encouragement. ${targetLangName} examples in CURLY ‘...’. No emoji or emoji descriptions. Read it mentally aloud — does it sound like a real tutor speaking?",
  "aiReply": {
    "selected_emotion": "Responder emotion (e.g., Helpful, Apologetic, Reassuring).",
    "interaction_type": "Exactly one of: Inquiry, Request, Observation, Opinion, Problem, Complaint, Social, Greeting.",
    "internal_scenario_summary": "English: who is responding, their emotion, the info given, why it answers intentText.",
    "sentence": "The reply in ${targetLangName}.",
    "translation": "Natural translation in ${sourceLangName}.",
    "pronunciation": "For zh-CN/zh: pinyin with tone marks (REQUIRED, non-empty). For ja: hiragana reading (REQUIRED, non-empty). For ru: full sentence with stress accents (´) on stressed vowels of multi-syllable words (REQUIRED, non-empty). For all others: empty string ''. **CRITICAL: an empty string for zh-CN/zh/ja/ru makes the response invalid.**",
    "scene_hint": "In ${sourceLangName}: who is speaking (role) and what they say, WITHOUT emotion tags.",
    "learning_tip": "In ${sourceLangName}: vocab/grammar/expression tip about this reply.",
    "establishedFacts": ["CUMULATIVE English list of EVERY attribute settled so far in this WHOLE conversation. Carry forward ALL items from the running-state list shown in Conversation Context above, ADD every attribute already visible in the turns, AND append any NEW attribute settled by the learner's current utterance or asked in THIS reply. Format each item as 'attribute: value' (e.g. 'birth_date: April 14 1971', 'seat: window', 'party_size: 4', 'payment: credit card'). If you are asking an attribute that has no value yet, write 'attribute: asked, awaiting answer'. A composite answer fills several items at once — list them separately. NEVER drop a previously-settled item; this array IS the conversation's memory and anything in it will never be re-asked. **NEVER downgrade a slot that already has a concrete value back to 'asked, awaiting answer' (e.g. once 'party_size: 8' is set, it must STAY 'party_size: 8' on every later turn — never write 'party_size: asked, awaiting answer' again).** Empty array [] ONLY on the very first turn when nothing is settled yet."]
  }
}`;
}

/**
 * Free Talking 세션 종료 시 핵심 표현 3~5개를 추출하는 prompt 빌더.
 *
 * 입력: 세션 전체 history (user_auto / user_free / ai 메시지들), 시나리오 메타.
 * 출력: 학습자가 Library에 저장할 가치가 있는 표현 3~5개.
 *   - 너무 generic한 인사/동의/감사 표현은 제외
 *   - 전문 용어 / 자주 쓰는 패턴 / 어려운 문법 / 상황 특화 표현 우선
 *   - 사용자(user_auto / user_free)와 상대(ai) 양쪽에서 모두 추출 가능
 */
function buildSummarizePrompt({
  history = [],
  scenarioMeta = {},
  targetLang,
  sourceLang,
  difficulty,
}) {
  const targetLangName = LANG_NAMES[targetLang] || 'English';
  const sourceLangName = LANG_NAMES[sourceLang] || 'Korean';
  const responderRole = scenarioMeta.responder_role || 'the other person';
  const sceneSummary = scenarioMeta.scene_summary_en || '(unspecified scene)';
  const diffDesc = getDifficultyDesc(difficulty, targetLang);

  const historyBlock = history.length > 0
    ? history.map(h => {
      const speaker = h.role === 'ai' ? 'PARTNER' : 'LEARNER';
      return `${speaker}: ${h.text || ''}`;
    }).join('\n')
    : '(empty conversation)';

  return `### [Role]
You are a Language Learning Curator. After a learner finished a Free Talking
practice session, your job is to extract 3~5 key expressions worth saving to
the learner's Library — phrases that gave concrete learning value in this
specific scene, calibrated to the learner's level.

---

### [Conversation Context]
Scene: ${sceneSummary}
Responder role: ${responderRole}
Target language: ${targetLangName}

Full conversation (oldest → newest):
${historyBlock}

---

### [Level-aware Extraction Priority]
The learner's level is **${difficulty || 'basic'}**.
${diffDesc}

Match extraction priority to this level:
- **basic**: Prefer single words and 2~3-word phrases / common collocations.
  AVOID idiomatic expressions and complex multi-clause sentences. Pick phrases
  the learner can reuse in everyday simple exchanges.
- **intermediate**: Prefer common collocations, practical phrasal verbs, polite
  fixed expressions (e.g., "Could you...?", "I'd like to ___", "Would it be
  possible to...?"). Avoid rare idioms and textbook-only phrases.
- **advanced**: Prefer nuanced idioms, register-shifting phrases (formal/informal
  pairs), domain-specific terminology, and culturally rich expressions. Single
  common words rarely qualify.

---

### [Selection Rules]
1. Pick **3 to 5 phrases**, in ${targetLangName}, from the conversation above.
2. Each phrase MUST be either:
   - A complete sentence said by either speaker, OR
   - A useful chunk (4+ words) embedded in a longer sentence.
3. Prefer phrases that meet ANY of these criteria (and match the level priority above):
   - Scene-specific vocabulary (e.g., 'open a savings account', 'window seat')
   - Common functional patterns (e.g., 'Could you tell me where...?', 'I'd like to ___')
   - Polite/formal register useful for the same situation type
   - Idiomatic expressions or phrasal verbs (intermediate+/advanced only)
4. AVOID:
   - Generic single-word fillers ('yes', 'okay', 'thanks', 'hello', 'goodbye')
   - Trivial greetings without scene context
   - Phrases the learner is unlikely to reuse outside this exact dialogue
   - For basic learners: any idiom or 3+ clause sentence
5. **Distribute** between LEARNER (what the user said or could say) and PARTNER (what the responder said) — at least 1 from each side if possible.
6. Preserve the EXACT wording from the conversation. Do NOT rephrase, translate, or "improve" the original phrase.

---

${languageComplianceBlock(sourceLangName, ['translation', 'why_useful'])}

Field-by-field language summary (combined):
  - "phrase"          → ${targetLangName} (target)
  - "translation"     → ${sourceLangName} (source)
  - "why_useful"      → ${sourceLangName} (source)
  - "source_role"     → literal English token 'learner' or 'partner'
  - "pronunciation"   → follows lang-specific rules above

---

### [Phrase field cleanliness — CRITICAL]
The "phrase" field MUST contain ONLY the pure word/phrase in ${targetLangName}.
NEVER include pronunciation, pinyin, hiragana, romanization, hanja, parenthetical
readings, or any annotation in the "phrase" field. Pronunciation goes ONLY in
the "pronunciation" field.

  Bad examples (rejected):
    "咖啡 (kāfēi)"           ← pinyin annotation in phrase
    "食べる（たべる）"       ← furigana annotation
    "おんがく (音楽)"        ← reverse-direction annotation
    "커피 (coffee)"          ← cross-language gloss
    "I'd like (저는) to..."  ← native-language gloss in target phrase

  Good examples:
    "咖啡"                   ← pure Chinese
    "食べる"                 ← kanji form (standard written)
    "音楽"                   ← kanji form, NOT "おんがく"
    "커피"                   ← pure Korean
    "I'd like to ___"        ← pure English

For Japanese: the "phrase" field MUST use the standard written form (kanji where
natural, e.g. "音楽" not "おんがく"). Hiragana reading goes ONLY in "pronunciation".

For Russian "pronunciation": rewrite the phrase with acute accent (´) on the
stressed vowel of each multi-syllable word (use standard Russian dictionary
accuracy; ё / single-syllable words need no accent).

---

### [Return ONLY valid JSON — no markdown code fence]
{
  "keyPhrases": [
    {
      "phrase": "The exact phrase or sentence in ${targetLangName} as it appeared in the conversation — PURE form, no annotations.",
      "translation": "Natural translation in ${sourceLangName}.",
      "why_useful": "In ${sourceLangName}, 1 short line: why this phrase is worth remembering for ${sceneSummary}, calibrated to ${difficulty || 'basic'} level.",
      "source_role": "Either 'learner' (LEARNER spoke it) or 'partner' (PARTNER spoke it).",
      "pronunciation": "For zh-CN/zh: pinyin with tone marks. For ja: hiragana reading of the kanji-form phrase. For ru: stress-accent form. For all others: empty string ''."
    }
  ]
}`;
}

// ─────────────────────────────────────────────────────────────────────────
// 프리토킹 "답 먼저" 경로 (2026-12-19)
//
// 옛 경로(buildReplyPrompt)는 한 번의 호출에 ① 말 고치기 ② 상대역 답 ③ 코칭 두 벌을 다 시켰다.
// 프롬프트가 3만 6천 자, 출력도 길어서 답이 늦었고, 답의 모양도 "반응 → 처리 → 다음 질문" 하나로
// 굳어 있어 면접처럼 들렸다. 상대역에게 성격이 없었고, 지금이 몇 번째 턴인지도 몰라 마지막 턴에
// 새 질문을 던진 채 대화가 끊겼다.
//
// 새 경로는 호출을 둘로 나눈다. 둘은 동시에 시작한다.
//   · buildFastReplyPrompt — 상대역의 답만. 짧은 프롬프트, 인물 카드, 턴 번호(마지막 턴은 마무리).
//   · buildCoachPrompt     — 말 고치기 + 코칭. 옛 프롬프트의 Phase 0·Phase 4 규칙을 그대로 쓴다.
// 앱은 답을 받는 즉시 보여 주고 읽어 주며, 코칭은 도착하는 대로 내 말풍선에 채운다.
//
// 새 앱이 mode:'split' 을 보낼 때만 이 경로를 탄다. 옛 앱의 요청은 buildReplyPrompt 그대로다.
// ─────────────────────────────────────────────────────────────────────────

// 상대역 인물 카드. 역할(호텔 직원·친구 등)과 상관없이 쓸 수 있는 성격만 둔다.
//   무례하거나 비꼬는 성격은 넣지 않는다 — 초보 학습자가 상대해야 하고, 격식체 장면에도 맞아야 한다.
const PERSONA_TRAITS = {
  'warm-chatty': 'Warm and talkative. Enjoys a little small talk and often adds a short personal comment or a friendly aside.',
  'calm-precise': 'Calm and precise. Says only what is needed, in a kind and steady way, and likes to confirm a detail before moving on.',
  'bright-eager': 'Bright and energetic. Reacts with real enthusiasm and loves to recommend something.',
  'dry-humor': 'Easygoing with a dry sense of humor. Drops a light, harmless joke now and then, then gets to the point.',
  'curious': 'Curious about people. Notices a small thing the other person said and asks about it out of real interest.',
  'tired-kind': 'A little tired after a long day, but kind. Honest and unhurried; admits when something is a hassle, then helps anyway.',
  'careful': 'Careful and a bit of a worrier. Double-checks things and gives a small warning or practical tip when it could help.',
  'laid-back': 'Laid-back and reassuring. Takes problems lightly and makes things feel easy.',
  'proud-expert': 'Knows this place and this work very well and is proud of it. Happily shares an insider tip or a personal favorite.',
  'shy-warming': 'A bit shy and unsure at first. Thinks out loud a little, then warms up as the talk goes on.',
};
const PERSONA_MOMENTS = {
  busy: 'You have a lot going on right now, so you keep things moving — but you stay friendly.',
  quiet: 'You are in no hurry right now and have time for this person.',
  plain: 'It is an ordinary moment in your day.',
};
const TRAIT_KEYS = Object.keys(PERSONA_TRAITS);
const MOMENT_KEYS = Object.keys(PERSONA_MOMENTS);

/** 새 세션용 인물 키를 하나 고른다(무작위). 예: 'curious/quiet' */
function pickPersonaKey(rand = Math.random) {
  const t = TRAIT_KEYS[Math.floor(rand() * TRAIT_KEYS.length)] || TRAIT_KEYS[0];
  const m = MOMENT_KEYS[Math.floor(rand() * MOMENT_KEYS.length)] || MOMENT_KEYS[0];
  return `${t}/${m}`;
}

/**
 * 앱이 되돌려 보낸 인물 키를 글로 바꾼다. 키는 표에 있는 것만 받는다(앱이 보낸 글을 프롬프트에 넣지 않는다).
 * 키가 없거나 모르는 값이면 장면 글자로 하나를 정한다 — 같은 세션 안에서는 매 턴 같은 인물이 나온다.
 */
function resolvePersona(key, seed = '') {
  let traitKey;
  let momentKey;
  if (typeof key === 'string') {
    const [t, m] = key.split('/');
    if (Object.prototype.hasOwnProperty.call(PERSONA_TRAITS, t)) traitKey = t;
    if (Object.prototype.hasOwnProperty.call(PERSONA_MOMENTS, m)) momentKey = m;
  }
  if (!traitKey || !momentKey) {
    let h = 0;
    for (const ch of String(seed)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    if (!traitKey) traitKey = TRAIT_KEYS[h % TRAIT_KEYS.length];
    if (!momentKey) momentKey = MOMENT_KEYS[(h >>> 8) % MOMENT_KEYS.length];
  }
  return { key: `${traitKey}/${momentKey}`, trait: PERSONA_TRAITS[traitKey], moment: PERSONA_MOMENTS[momentKey] };
}

// 지금이 몇 번째 주고받기인지 → 답의 방향. 숫자가 이상하면 아무 말도 넣지 않는다.
function turnPositionBlock(turnIndex, turnLimit) {
  const n = Number(turnIndex);
  const limit = Number(turnLimit);
  if (!Number.isInteger(n) || !Number.isInteger(limit) || n < 1 || limit < 1 || limit > 50) {
    return 'The conversation is under way. Keep it moving naturally.';
  }
  if (n >= limit) {
    return `This is the LAST exchange (${limit} of ${limit}). Your line has two short parts:
  1) respond to what they just said — answer it, settle it or confirm it in a few words;
  2) then END the conversation in character, with a closing line this person would really say at this point (a wish, a thank-you, a goodbye, or a final action such as handing something over). This closing part is REQUIRED — a line that only answers is not enough.
Do NOT ask a question. Do NOT open a new topic. For this one line you may use up to 3 short sentences. After your line, nothing should be left hanging.`;
  }
  if (n === limit - 1) {
    return `This is exchange ${n} of ${limit} — one more comes after this. Start landing the conversation: if the main business (the order, booking, problem, plan…) is not settled yet, settle it now instead of opening a new thread.`;
  }
  return `This is exchange ${n} of ${limit}. There is room — let the conversation breathe.`;
}

// 직전에 상대역이 질문으로 끝냈는지 보고 이번 답의 맺음을 정한다.
//   진짜 모델로 돌려 보니(2026-12-20) 맡겨 두면 5턴에 질문이 0~1번뿐이라 학습자가 받을 말이 없었다.
//   → 질문 다음엔 질문 없이, 질문 없던 다음엔 짧은 질문으로 차례를 넘긴다. 마지막 턴은 turnPositionBlock 이 정한다.
//   hint = 규칙 2 에 붙는 설명, ending = 출력 칸("sentence") 설명에 붙는 한 줄(모델이 가장 잘 따르는 자리).
function replyRhythmHint(history, turnIndex, turnLimit) {
  const n = Number(turnIndex);
  const limit = Number(turnLimit);
  if (Number.isInteger(n) && Number.isInteger(limit) && limit >= 1 && n >= limit) {
    return { hint: '', ending: ' This is your final line: it MUST finish with a short closing phrase (a wish, a thank-you or a goodbye) and must NOT contain a question.' };
  }
  const list = Array.isArray(history) ? history : [];
  let lastAi = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const h = list[i];
    if (h && h.role === 'ai' && typeof h.text === 'string' && h.text.trim()) { lastAi = h.text; break; }
  }
  if (!lastAi) return { hint: '', ending: '' };
  if (/[?？]/.test(lastAi)) {
    return {
      hint: 'Your previous line asked them something. So this time do NOT end with a question — use (a) or (b), and leave them something concrete to react to.',
      ending: ' This time it must NOT end with a question.',
    };
  }
  return {
    hint: 'Your previous line did not ask them anything. So this time use (c): end by handing the turn back with ONE short, easy question or an either-or choice that moves this scene forward — about something NEW, never about anything already settled or already answered.',
    ending: ' This time it MUST end with one short, easy question or an either-or choice (about something not yet settled).',
  };
}

/**
 * 상대역의 답만 만드는 짧은 프롬프트.
 * @param {object} args
 * @param {{trait: string, moment: string}} args.persona  resolvePersona() 결과
 * @param {number} [args.turnIndex]  이번이 몇 번째 자유 발화인지(1부터)
 * @param {number} [args.turnLimit]  세션의 자유 발화 한도
 */
function buildFastReplyPrompt({
  rawSttText,
  history = [],
  scenarioMeta = {},
  targetLang,
  sourceLang,
  difficulty,
  speechStyle,
  establishedFacts = [],
  persona,
  turnIndex,
  turnLimit,
  avoidLine,
}) {
  const targetLangName = LANG_NAMES[targetLang] || 'English';
  const sourceLangName = LANG_NAMES[sourceLang] || 'Korean';
  const diffDesc = getDifficultyDesc(difficulty, targetLang);
  const styleDesc = STYLE_DESC[speechStyle] || STYLE_DESC.formal;
  const responderRole = scenarioMeta.responder_role || 'the other person';
  const sceneSummary = scenarioMeta.scene_summary_en || '(unspecified scene)';
  const who = persona && persona.trait ? persona : resolvePersona(null, `${sceneSummary}|${responderRole}`);

  const recent = history.slice(-30);
  const historyBlock = recent.length > 0
    ? recent.map(h => `${h.role === 'ai' ? 'YOU' : 'THEM'}: ${h.text || ''}`).join('\n')
    : '(nothing yet — this is their first line)';

  const priorFacts = Array.isArray(establishedFacts)
    ? establishedFacts.filter(f => typeof f === 'string' && f.trim())
    : [];
  const factsBlock = priorFacts.length > 0
    ? priorFacts.map(f => `  ✓ ${f}`).join('\n')
    : '  (nothing settled yet)';
  const rhythm = replyRhythmHint(recent, turnIndex, turnLimit);

  return `You are an actor in a live spoken role-play with a language learner. Here you are NOT a teacher and NOT an assistant — you are the person described below, having a real conversation.

### Who you are
- Role: ${responderRole}
- Character: ${who.trait}
- Right now: ${who.moment}
Let this character show in WHAT you say (a reaction, a small comment, the way you offer help) — never through hard words or long sentences.

### The scene
${sceneSummary}

### The conversation so far (oldest → newest; "YOU" is you, "THEM" is the learner)
${historyBlock}
THEM (just now): "${rawSttText}"

Their words reach you through speech recognition, which sometimes mishears a word. Work out what they most plausibly meant in this scene (at an airport, "date number" means "gate number") and respond to that — without mentioning the mishearing. Only if you truly cannot tell what they meant, ask them, in character and in a few words, to say it again.

### Already settled — never ask for these again
${factsBlock}

### How to answer — like a person, not a form
1. Respond to what they JUST said: answer their question, do what they asked, or react to their comment. Their line decides your reply — not a checklist of your own. If they said two things (an answer AND a question), deal with both, briefly.
2. Then keep the talk alive in ONE of these ways — whatever this character would naturally do at this moment:
   (a) add one concrete piece of information or an offer,
   (b) make a short comment or a small personal remark that fits your character,
   (c) hand the turn back with ONE short, easy question or an either-or choice.
   Do not interview them — and do not leave them with nothing to say either.${rhythm.hint ? `\n   ${rhythm.hint}` : ''}
3. Be concrete: real names, prices, times, places. Never placeholders such as ○○, XX, ___ or [name].
4. No repetition: do not greet again, do not re-explain the scene, do not re-ask anything settled or already answered, do not echo their sentence back to them, and do not reuse a sentence or an opening you already used.${typeof avoidLine === 'string' && avoidLine.trim() ? `\n   You have ALREADY said this exact line earlier: "${avoidLine.trim().slice(0, 300)}" — do NOT say it again. Say something new that fits what they just said.` : ''}
5. Stay consistent with everything said so far, and stay ${responderRole} from start to finish.
6. Length: 1–2 short spoken sentences. ${difficulty === 'basic' ? 'The learner is a beginner: easy, common words and simple patterns only.' : 'Real-time pace — not a monologue.'}

### Where you are in the conversation
${turnPositionBlock(turnIndex, turnLimit)}

### Language of your line
Speak only ${targetLangName}. Level:
${diffDesc}

Style:
${styleDesc}

${difficulty === 'basic' ? 'Standard, predictable everyday phrases are preferred. No slang.' : 'Natural present-day everyday speech, not stiff textbook phrases.'}
Plain script only: no readings in parentheses (no furigana, no pinyin, no glosses), no emoji, no stage directions.

${languageComplianceBlock(sourceLangName, ['translation', 'scene_hint', 'learning_tip'])}

### Return ONLY valid JSON — no markdown code fence
{
  "meant": "English, at most 12 words: what THEM most plausibly meant just now.",
  "sentence": "Your spoken line in ${targetLangName}.${rhythm.ending}",
  "selected_emotion": "One word for how you sound (e.g., Friendly, Cheerful, Calm, Curious, Apologetic, Concerned, Excited).",
  "translation": "Natural translation of your line in ${sourceLangName}.",
  "pronunciation": "For zh-CN/zh: pinyin with tone marks (REQUIRED, non-empty). For ja: hiragana reading (REQUIRED, non-empty). For ru: full sentence with stress accents (´) on stressed vowels of multi-syllable words (REQUIRED, non-empty). For all others: empty string ''.",
  "scene_hint": "In ${sourceLangName}, one short sentence: who is speaking (role) and what they are doing in this line. No emotion tags.",
  "learning_tip": "In ${sourceLangName}, one short sentence: a useful word, grammar point or expression from your line.",
  "establishedFacts": ["CUMULATIVE English list of every attribute settled so far in the WHOLE conversation, each as 'attribute: value' (e.g. 'party_size: 4', 'seat: window'). Carry forward EVERY item from 'Already settled' above, add anything the learner just settled, and for something you ask now that has no value yet write 'attribute: asked, awaiting answer'. Never drop an item and never turn a concrete value back into 'asked, awaiting answer'. Empty array [] only when nothing is settled."]
}`;
}

/**
 * 말 고치기(intentText) + 튜터 코칭만 만드는 프롬프트. 상대역의 답은 만들지 않는다.
 * 규칙은 옛 답 프롬프트의 Phase 0 과 Phase 4(phase4CoachingBlock)를 그대로 쓴다.
 */
function buildCoachPrompt({
  rawSttText,
  history = [],
  scenarioMeta = {},
  targetLang,
  sourceLang,
  difficulty,
}) {
  const targetLangName = LANG_NAMES[targetLang] || 'English';
  const sourceLangName = LANG_NAMES[sourceLang] || 'Korean';
  const responderRole = scenarioMeta.responder_role || 'the other person';
  const sceneSummary = scenarioMeta.scene_summary_en || '(unspecified scene)';

  const recent = history.slice(-30);
  const historyBlock = recent.length > 0
    ? recent.map(h => {
      const speaker = h.role === 'ai' ? 'PARTNER' : 'LEARNER';
      let line = `${speaker}: ${h.text || ''}`;
      if (h.role !== 'ai' && h.coachingTip) {
        line += `\n    [tutor's prior note to learner in ${sourceLangName}: "${h.coachingTip}"]`;
      }
      return line;
    }).join('\n')
    : '(no prior turns — this is the first free utterance)';

  return `### [Role]
You are a warm 1:1 language tutor. A learner is practicing speaking ${targetLangName} at **${difficulty || 'basic'}** level in a role-play. They just spoke; speech-to-text returned a possibly imperfect transcript. You will (A) recover the learner's INTENDED sentence and (B) write a private coaching note about what they ACTUALLY said. You do NOT write the role-play partner's reply — that is produced separately.

---

### [Conversation Context — use in BOTH Phase 0 and Phase 4]
Scene: ${sceneSummary}
The learner is talking to: ${responderRole}
Target language: ${targetLangName}

Conversation so far (oldest → newest, last ${recent.length} turn(s)):
${historyBlock}

What the learner just spoke (may contain mishears from speech recognition):
  SpokenInput: "${rawSttText}"

(Note: "SpokenInput" is an INTERNAL label for your reference only. Never quote
this label or words like "STT", "transcript", "intent recovery", "the system"
in any user-facing field — see Strict Rules.)

---

### [Phase 0: Intent Recovery — produces intentText]
Use the Conversation Context above. Recovery rules:
1. If SpokenInput is grammatically reasonable AND fits the conversation context, return it AS-IS as intentText.
2. If SpokenInput contains likely STT mishears (homophones, dropped words, wrong tense) given the context, correct ONLY those minimal misrecognitions to produce a fluent ${targetLangName} sentence the learner most likely intended. Examples:
   - "I boat a new car" → "I bought a new car" (homophone bought↔boat)
   - "where is bath room" → "Where is the bathroom?" (article + capitalization + punctuation)
3. Do NOT rewrite the learner's vocabulary level or change the meaning. Stay close to SpokenInput — only fix obvious STT artifacts.
4. Preserve the learner's likely tone (casual/formal) — do not over-polish.
5. If SpokenInput is too garbled or empty to recover (less than 2 plausible words), set intentText to SpokenInput verbatim.
Set intentWasCorrected to true only when intentText differs from SpokenInput by more than punctuation or capitalization.

---

${phase4CoachingBlock({ sourceLangName, targetLangName, sceneSummary })}

---

### [Strict Rules]
1. **No reading aids — CRITICAL**: NEVER insert parenthetical readings such as 脚（あし） for Japanese, or pinyin annotations for Chinese, in intentText. Plain script only.
2. **No emoji AND no verbatim emoji descriptions** in any field ("thumbs up", "clapping hands", "엄지 척" and the like are banned in ALL languages). Natural praise words in ${sourceLangName} are fine.
3. **userCoachingTip and userCoachingNarration are BOTH required**, both strictly in **${sourceLangName}**, both addressing the SAME Phase 4 Branch / learning point. **If your draft is in any language other than ${sourceLangName}, rewrite it in ${sourceLangName} before returning the JSON.**
4. BOTH coaching fields MUST evaluate against SpokenInput (what the learner actually said) — never praise using intentText quotes when intentText differs from SpokenInput in a real word. See Phase 4 Branch B.
5. BOTH coaching fields MUST wrap ${targetLangName} example words in **Unicode curly single quotes ‘...’ (U+2018 / U+2019)** — NOT straight ASCII quotes. ${sourceLangName} text is unquoted.
6. **No internal label leak — CRITICAL**: NEVER use "SpokenInput", "intentText", "STT", "transcript", "intent recovery", "the system", "system corrected" or "auto-corrected" in any field. Speak as a tutor would in natural human language.
7. **No system-action ghost praise — CRITICAL**: the learner does NOT know their words were auto-corrected. Never praise them for "correcting" or "catching" anything the system did. Real praise is only for things the learner truly did.
8. **No diagnostic / system-report phrasing**: write like a tutor speaking ("It sounded like ‘…’ — you probably meant ‘…’"), never like a report ("Your X was heard as Y").
9. **No placeholder markers — CRITICAL**: never output ○○ / ×× / ___ / XXX / [city] and the like. Always use concrete, realistic, scene-appropriate words.
10. **No repeated coaching point**: read the tutor's prior notes in the conversation above. Do NOT make a point that an earlier note already made (the same expression, or the same advice such as "add ‘please’"). If this line needs no fix, praise ONE specific thing in THIS line that no earlier note mentioned, or offer ONE natural alternative phrasing that is new.
11. **You only see recognized text — you did not hear audio.** Comment on how something "sounded" ONLY when a real word in SpokenInput differs from intentText (Phase 4 Branch B). If intentText equals SpokenInput apart from punctuation, capitalization or fillers, say nothing about pronunciation or sounds.
12. **intentText stays entirely in ${targetLangName}**, in the same script the learner used — never write any part of it (not even a short interjection) in ${sourceLangName}.

---

${languageComplianceBlock(sourceLangName, ['intentTranslation', 'userCoachingTip', 'userCoachingNarration'])}

---

### [Return ONLY valid JSON — no markdown code fence]
{
  "intentText": "The learner's most likely intended sentence in ${targetLangName} (== SpokenInput if no correction needed).",
  "intentWasCorrected": true,
  "intentTranslation": "Translation of intentText in ${sourceLangName}.",
  "userCoachingTip": "(DISPLAY — shown on the learner's card in the UI). In ${sourceLangName}, 1~2 SHORT sentences (~80 chars max). Tutor coaching evaluated against SpokenInput (what the learner actually said), NOT intentText. Apply the Phase 4 Decision Flow (Branch B → C → A). ${targetLangName} example words in Unicode CURLY single quotes ‘...’. No emoji. Compact, scannable.",
  "userCoachingNarration": "(SPOKEN — the richer version of the SAME coaching point). In ${sourceLangName}, 2~4 sentences (~150~250 chars total), each sentence ≤ ~50 chars. Brief acknowledgement → what was heard/intended → concrete tip → encouragement. No filler, no meta-introducer, no abbreviations. ${targetLangName} examples in CURLY ‘...’. No emoji."
}`;
}

module.exports = {
  buildStartPrompt, buildReplyPrompt, buildSummarizePrompt,
  buildFastReplyPrompt, buildCoachPrompt, pickPersonaKey, resolvePersona,
};
