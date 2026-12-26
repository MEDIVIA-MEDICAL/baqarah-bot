// lib/telegram.js
// دوال بسيطة للإرسال عن طريق Telegram Bot API مباشرة (من غير polling)
// عشان تشتغل تمام جوه Vercel serverless functions.

const TELEGRAM_API = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}`;

// المحادثات اللي تيليجرام قال إن المستخدم حاظر البوت فيها (بيستخدمها الكرون عشان يوقّف الإرسال ليهم)
const blockedChats = new Set();

// بترجع true لو آخر محاولة إرسال للمحادثة دي فشلت بسبب الحظر، وبتمسح العلامة
function consumeBlocked(chatId) {
  const key = String(chatId);
  const had = blockedChats.has(key);
  blockedChats.delete(key);
  return had;
}

const NETWORK_RETRY_DELAYS_MS = [400, 1500]; // لو الاتصال بتيليجرام اتقطع لحظيًا (fetch failed) نحاول تاني
const TELEGRAM_TIMEOUT_MS = 25 * 1000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callTelegram(method, payload) {
  let rateRetries = 0;
  let networkRetries = 0;
  while (true) {
    let data;
    try {
      const res = await fetch(`${TELEGRAM_API}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
      data = await res.json();
    } catch (err) {
      // انقطاع اتصال لحظي: بنعيد نفس الطلب بدل ما المستخدم كله يفشل ويتبعتله من الأول
      if (networkRetries < NETWORK_RETRY_DELAYS_MS.length) {
        await pause(NETWORK_RETRY_DELAYS_MS[networkRetries]);
        networkRetries += 1;
        continue;
      }
      throw err;
    }
    if (data.ok) return data;

    // لو تيليجرام قال "بطّأ شوية" (429)، بنستنى المدة اللي حددها ونحاول تاني بدل ما الرسالة تضيع
    const retryAfter = data.parameters && data.parameters.retry_after;
    if (data.error_code === 429 && retryAfter && retryAfter <= 10 && rateRetries < 2) {
      rateRetries += 1;
      await pause((retryAfter + 0.5) * 1000);
      continue;
    }
    if (data.error_code === 403 && /blocked|deactivated/i.test(String(data.description || '')) && payload && payload.chat_id) {
      blockedChats.add(String(payload.chat_id));
    }
    console.error(`Telegram API error (${method}):`, data);
    return data;
  }
}

function sendMessage(chatId, text, extra = {}) {
  return callTelegram('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    ...extra,
  });
}

function sendPhoto(chatId, photoUrl, caption = '') {
  return callTelegram('sendPhoto', {
    chat_id: chatId,
    photo: photoUrl,
    caption,
    parse_mode: 'HTML',
  });
}

// ملف (مستند) بدون ضغط: مناسب لخرائط كبيرة عشان الصورة تفضل واضحة لما المستخدم يفتحها
function sendDocument(chatId, documentUrl, caption = '') {
  return callTelegram('sendDocument', {
    chat_id: chatId,
    document: documentUrl,
    caption,
    parse_mode: 'HTML',
  });
}

function sendAudio(chatId, audioUrl, caption = '') {
  return callTelegram('sendAudio', {
    chat_id: chatId,
    audio: audioUrl,
    caption,
    parse_mode: 'HTML',
  });
}

function sendVideo(chatId, videoUrl, caption = '') {
  return callTelegram('sendVideo', {
    chat_id: chatId,
    video: videoUrl,
    caption,
    parse_mode: 'HTML',
  });
}

function answerCallbackQuery(callbackQueryId, text) {
  return callTelegram('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text,
    show_alert: false,
  });
}

// بيبعت صفحة اليوم كاملة: خريطة ذهنية + صوت + تفسير
async function sendDailyPage(chatId, content) {
  await sendMessage(
    chatId,
    `📖 <b>صفحة اليوم: ${content.pageNumber}</b>\n(${content.versesRange})`
  );

  if (content.quranPageImageUrl) {
    await sendPhoto(chatId, content.quranPageImageUrl, '📄 نص الصفحة من المصحف');
  }

  if (content.videoUrl) {
    await sendVideo(chatId, content.videoUrl, '🎥 فيديو قراءة الصفحة - د. أيمن سويد');
  }

  if (content.audioUrl) {
    await sendAudio(
      chatId,
      content.audioUrl,
      content.audioUrl2 ? '🎧 ملف صوتي (1/2)' : '🎧 ملف صوتي لتلاوة الصفحة'
    );
  }

  if (content.audioUrl2) {
    await sendAudio(chatId, content.audioUrl2, '🎧 ملف صوتي (2/2)');
  }

  if (content.mindmapImageUrl) {
    await sendPhoto(chatId, content.mindmapImageUrl, '🧠 الخريطة الذهنية للصفحة');
  }

  if (content.tafsirText) {
    await sendMessage(chatId, `📝 <b>التفسير:</b>\n${content.tafsirText}`);
  }

  // صورة أو ملف إضافي (اختياري): extra_photo في تاب Content. extra_type = document يبعته كملف بدل صورة.
  if (content.extraPhoto) {
    const caption = content.extraCaption || '🗺️ خريطة إضافية';
    if (String(content.extraType || '').trim().toLowerCase() === 'document') {
      await sendDocument(chatId, content.extraPhoto, caption);
    } else {
      await sendPhoto(chatId, content.extraPhoto, caption);
    }
  }
}

// بيبعت سؤال تثبيت بعد صفحة معينة (يوم 2/4/6 من الدورة) - نوعه اختيارات
const QUICK_HEADER = '🧩 <b>سؤال تثبيت:</b>\n';

function sendQuickCheck(chatId, quiz, pageNumber, occurrence = 0) {
  const buttons = Object.entries(quiz.options)
    .filter(([, text]) => text)
    .map(([key, text]) => [
      {
        text: `${key}) ${text}`,
        // الصيغة: quick:رقم_الصفحة:ترتيب_السؤال:الاختيار
        callback_data: `quick:${pageNumber}:${occurrence}:${key}`,
      },
    ]);

  return sendMessage(chatId, `${QUICK_HEADER}${quiz.question}`, {
    reply_markup: { inline_keyboard: buttons },
  });
}

// بيبعت سؤال تثبيت واحد حسب نوعه (اختيارات أو إكمال آية)
function sendQuickCheckQuestion(chatId, quiz, pageNumber, occurrence = 0) {
  if (quiz.type === 'complete') {
    return sendSelfCheck(chatId, quiz, `quickdone:${pageNumber}:${occurrence}`);
  }
  return sendQuickCheck(chatId, quiz, pageNumber, occurrence);
}

// بتعدّل رسالة السؤال بعد ما المستخدم يجاوب: الاختيارات بتفضل ظاهرة (✅ الصح، ❌ اختياره لو غلط)
// والأزرار بتتشال، فمفيش ضغط مرتين على نفس السؤال. بتستخدم لسؤال "سمّعتها" كمان.
async function finishQuestionMessage(chatId, messageId, header, quiz, chosen) {
  if (!messageId) return;
  let body;
  if (quiz.type === 'complete') {
    body = `🎙️ ${quiz.question}\n\n✅ سمّعتها`;
  } else {
    const lines = Object.entries(quiz.options || {})
      .filter(([, text]) => text)
      .map(([key, text]) => {
        const mark = key === quiz.correct ? '✅' : key === chosen ? '❌' : '▫️';
        return `${mark} ${key}) ${escapeHtml(text)}`;
      });
    body = `${quiz.question}\n\n${lines.join('\n')}`;
  }
  const r = await callTelegram('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: `${header || ''}${body}`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [] },
  });
  if (!r || !r.ok) await clearKeyboard(chatId, messageId); // لو التعديل فشل، نشيل الأزرار على الأقل
}

// بتنسخ رسالة (بنفس شكلها بالظبط: نص منسّق أو صورة أو صوت) لمحادثة تانية، من غير "forwarded from"
function copyMessage(toChatId, fromChatId, messageId) {
  return callTelegram('copyMessage', {
    chat_id: toChatId,
    from_chat_id: fromChatId,
    message_id: messageId,
  });
}

// بتعدّل نص رسالة (وبتشيل أزرارها)
async function editMessageText(chatId, messageId, html) {
  if (!messageId) return;
  await callTelegram('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: html,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [] },
  });
}

// بيجيب اسم ويوزر مستخدم من تيليجرام (للمحادثات الخاصة)
async function getChatInfo(chatId) {
  const res = await callTelegram('getChat', { chat_id: chatId });
  return (res && res.ok && res.result) || {};
}

// بيشيل أزرار رسالة بعد ما المستخدم يجاوب (عشان مفيش ضغط مرتين ولا تكرار للسؤال اللي بعده)
async function clearKeyboard(chatId, messageId) {
  if (!messageId) return;
  try {
    await callTelegram('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
  } catch (err) {
    console.error('clearKeyboard failed:', err.message);
  }
}

// بيبعت سؤال "إكمال الآية" كزرار تعليم ذاتي بس - المستخدم يسمّع بنفسه من الصوت/الفيديو
// وبعدين يضغط الزرار عشان يأكّد إنه سمّعها، من غير أي تصحيح آلي للنص
function sendSelfCheck(chatId, quiz, callbackData) {
  return sendMessage(chatId, `🎙️ ${quiz.question}`, {
    reply_markup: {
      inline_keyboard: [[{ text: '✅ سمّعتها', callback_data: callbackData }]],
    },
  });
}

// بيبعت سؤال من ضمن كويز المراجعة الكبير (يوم 7) - نوعه اختيارات. رقم السؤال
// مش محتاج نبعته في الزرار، لأن البوت بيتابعه من شيت التقدم بتاع المستخدم نفسه.
function sendReviewQuestion(chatId, quiz, questionNumber, totalQuestions) {
  const buttons = Object.entries(quiz.options)
    .filter(([, text]) => text)
    .map(([key, text]) => [
      {
        text: `${key}) ${text}`,
        callback_data: `review:${quiz.pageNumber}:${quiz.occurrence}:${key}`, // الزرار شايل رقم سؤاله
      },
    ]);

  return sendMessage(
    chatId,
    `🌟 <b>سؤال المراجعة (${questionNumber}/${totalQuestions}):</b>\n${quiz.question}`,
    { reply_markup: { inline_keyboard: buttons } }
  );
}

// نسخة "إكمال الآية" جوه يوم المراجعة الكبير - زرار تعليم ذاتي برضو
function sendReviewSelfCheck(chatId, quiz, questionNumber, totalQuestions) {
  return sendMessage(
    chatId,
    `🌟 <b>سؤال المراجعة (${questionNumber}/${totalQuestions}):</b>\n🎙️ ${quiz.question}`,
    {
      reply_markup: {
        inline_keyboard: [[{ text: '✅ سمّعتها', callback_data: `reviewdone:${quiz.pageNumber}:${quiz.occurrence}` }]],
      },
    }
  );
}

// بيبعت سؤال من ضمن اختبار محطة (صفحة 21/41/49 مثلاً) - نوعه اختيارات
function sendMilestoneQuestion(chatId, quiz, questionNumber, totalQuestions) {
  const buttons = Object.entries(quiz.options)
    .filter(([, text]) => text)
    .map(([key, text]) => [
      { text: `${key}) ${text}`, callback_data: `milestone:${quiz.occurrence}:${key}` },
    ]);

  return sendMessage(
    chatId,
    `🏁 <b>سؤال اختبار المحطة (${questionNumber}/${totalQuestions}):</b>\n${quiz.question}`,
    { reply_markup: { inline_keyboard: buttons } }
  );
}

// بيبعت رسالة نتيجة اختبار المحطة - مفيهاش أي إيقاف، تشجيع بس والاستمرار عادي
function sendMilestoneResult(chatId, score, total) {
  return sendMessage(
    chatId,
    `🏁 <b>نتيجة اختبار المحطة: ${score} من ${total}</b>\n` +
      'استمر، كل اختبار بيثبّت حفظك أكتر 🌿'
  );
}

// بيبعت رسالة النتيجة + اختيار "تعيد ولا تكمل" لما نتيجة المراجعة تكون أقل من النص
function sendRepeatChoice(chatId, score, total) {
  return sendMessage(
    chatId,
    `📊 <b>نتيجتك في الاختيارات: ${score} من ${total}</b>\n` +
      'عايزة تعيدي نفس الصفحات التلاتة ولا تكمّلي عادي؟',
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔁 أعيد الصفحات', callback_data: 'reviewchoice:repeat' }],
          [{ text: '➡️ أكمّل', callback_data: 'reviewchoice:continue' }],
        ],
      },
    }
  );
}

// نسخة تذكير بس (من غير رقم النتيجة، لأنها بالفعل اتبعتت قبل كده)
function sendRepeatChoiceReminder(chatId) {
  return sendMessage(chatId, '⏰ متنسيش تختاري: تعيدي الصفحات ولا تكمّلي؟', {
    reply_markup: {
      inline_keyboard: [
        [{ text: '🔁 أعيد الصفحات', callback_data: 'reviewchoice:repeat' }],
        [{ text: '➡️ أكمّل', callback_data: 'reviewchoice:continue' }],
      ],
    },
  });
}

// بيبعت نتيجة الإجابة مع التعليق (explanation) اللي مكتوب في الشيت.
// لو الإجابة غلط بيعرض الإجابة الصحيحة كمان. correctTitle اختياري عشان نغيّر عنوان الإجابة الصح.
function sendAnswerFeedback(chatId, quiz, correct, correctTitle) {
  const lines = [correct ? `<b>${escapeHtml(correctTitle || '✅ إجابة صحيحة')}</b>` : '<b>❌ إجابة غير صحيحة</b>'];
  if (!correct && quiz.options && quiz.options[quiz.correct]) {
    lines.push(`الإجابة الصحيحة: ${quiz.correct}) ${escapeHtml(quiz.options[quiz.correct])}`);
  }
  if (quiz.explanation) {
    lines.push('', `💡 ${escapeHtml(quiz.explanation)}`);
  }
  return sendMessage(chatId, lines.join('\n'));
}

// بيبعت رسالة تحفيزية قبل صفحة اليوم الجديدة
function sendMotivation(chatId, text) {
  return sendMessage(chatId, `🌟 ${text}`);
}

// ---------- الرسالة المثبتة ----------

// نص بيكتبه المستخدم (إنتِ) من الشيت ممكن فيه < أو & فتكسر تنسيق HTML، فبنهرّبهم
function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// تيليجرام بيرفض رسالة نصية أطول من 4096 حرف، فبنقسّم النص الطويل على أكتر من رسالة
function splitText(text, maxLen = 4000) {
  const chunks = [];
  let rest = String(text);
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen / 2) cut = maxLen;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

// بيشوف هل في شات المستخدم رسالة مثبتة بالفعل (عشان منبعتش المثبت أكتر من مرة)
async function hasPinnedMessage(chatId) {
  const res = await callTelegram('getChat', { chat_id: chatId });
  return !!(res && res.ok && res.result && res.result.pinned_message);
}

// بيبعت الرسالة المثبتة (عنوان + زرار لكل قسم) ويثبتها في شات المستخدم مع البوت
// أزرار القايمة المثبتة: زرار لكل قسم من تاب Pinned + زرار صفحة اليوم
function buildMenuKeyboard(config) {
  const buttons = config.sections.map((section, index) => [
    { text: section.name, callback_data: `info:${index}` },
  ]);
  // زرار ثابت في آخر القائمة: يبعتلك آخر صفحة وصلتلك تاني
  buttons.push([{ text: '📖 ابعتلي صفحة اليوم', callback_data: 'today' }]);
  return buttons;
}

async function sendAndPinMenu(chatId, config, options = {}) {
  const introText = config.introText || 'اختاري من القائمة:';
  const buttons = buildMenuKeyboard(config);

  const sent = await callTelegram('sendMessage', {
    chat_id: chatId,
    text: escapeHtml(introText),
    parse_mode: 'HTML',
    disable_notification: !!options.silent,
    ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });

  const messageId = sent && sent.result && sent.result.message_id;
  if (!messageId) return;

  // نشيل أي تثبيت قديم الأول عشان ميتراكمش أكتر من رسالة مثبتة
  await callTelegram('unpinAllChatMessages', { chat_id: chatId });
  await callTelegram('pinChatMessage', {
    chat_id: chatId,
    message_id: messageId,
    disable_notification: true,
  });
}

// بتحدّث أزرار الرسالة المثبتة الموجودة عند مستخدم (من غير ما تبعتله رسالة جديدة).
// بترجع: 'updated' | 'same' | 'no_pinned' (مفيش قايمة مثبتة عنده) | 'failed'
async function refreshPinnedKeyboard(chatId, config) {
  const chat = await callTelegram('getChat', { chat_id: chatId });
  if (!chat || !chat.ok) return 'failed';
  const pinned = chat.result && chat.result.pinned_message;
  if (!pinned) return 'no_pinned';

  const current = pinned.reply_markup && pinned.reply_markup.inline_keyboard;
  const isOurMenu =
    Array.isArray(current) &&
    current.some((row) => row.some((b) => String(b.callback_data || '').startsWith('info:')));
  if (!isOurMenu) return 'no_pinned';

  const wanted = buildMenuKeyboard(config);
  const simplify = (kb) => JSON.stringify(kb.map((row) => row.map((b) => [b.text, b.callback_data])));
  if (simplify(current) === simplify(wanted)) return 'same';

  const result = await callTelegram('editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: pinned.message_id,
    reply_markup: { inline_keyboard: wanted },
  });
  return result && result.ok ? 'updated' : 'failed';
}

// تيليجرام بيرفض تعليق (caption) أطول من 1024 حرف تحت صورة/فيديو/صوت،
// فلو التعليق طويل بنبعت الملف من غير تعليق وبعده التعليق كرسالة نصية عادية
const CAPTION_LIMIT = 1000;

async function sendMediaItem(chatId, sender, item) {
  const caption = item.caption || '';
  if (caption.length > CAPTION_LIMIT) {
    await sender(chatId, item.content, '');
    for (const chunk of splitText(caption)) {
      await sendMessage(chatId, escapeHtml(chunk));
    }
  } else {
    await sender(chatId, item.content, caption ? escapeHtml(caption) : '');
  }
}

// بيبعت كل محتوى قسم معين (نصوص / صور / فيديوهات / صوت) بالترتيب
async function sendSectionItems(chatId, items) {
  for (const item of items) {
    if (item.type === 'photo') {
      await sendMediaItem(chatId, sendPhoto, item);
    } else if (item.type === 'video') {
      await sendMediaItem(chatId, sendVideo, item);
    } else if (item.type === 'audio') {
      await sendMediaItem(chatId, sendAudio, item);
    } else if (item.type === 'document') {
      await sendMediaItem(chatId, sendDocument, item);
    } else {
      for (const chunk of splitText(item.content)) {
        await sendMessage(chatId, escapeHtml(chunk));
      }
    }
  }
}

module.exports = {
  sendMessage,
  sendPhoto,
  sendAudio,
  sendVideo,
  sendRepeatChoice,
  sendRepeatChoiceReminder,
  sendMotivation,
  sendAnswerFeedback,
  sendAndPinMenu,
  hasPinnedMessage,
  sendSectionItems,
  sendDailyPage,
  sendQuickCheck,
  sendQuickCheckQuestion,
  sendDocument,
  refreshPinnedKeyboard,
  consumeBlocked,
  editMessageText,
  copyMessage,
  getChatInfo,
  QUICK_HEADER,
  finishQuestionMessage,
  clearKeyboard,
  sendSelfCheck,
  sendReviewQuestion,
  sendReviewSelfCheck,
  sendMilestoneQuestion,
  sendMilestoneResult,
  answerCallbackQuery,
};
