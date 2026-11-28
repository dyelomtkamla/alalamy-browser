'use strict';
/* نقل البيانات لجهاز تاني: تصدير ملف واحد محمي بباسورد واستيراده على الجهاز الجديد */

const fmtSize = (b) => b > 1 << 30 ? (b / (1 << 30)).toFixed(1) + ' GB' : b > 1 << 20 ? (b / (1 << 20)).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';

// نافذة "جاري..." فيها عداد بيتحدث
function transferBusy(title) {
  const info = el('div', { class: 'sdesc' }, 'لحظة...');
  const ov = el('div', { class: 'askOverlay' }, el('div', { class: 'askBox' }, el('h3', {}, title), info,
    el('div', { class: 'sdesc' }, 'ماتقفلش المتصفح لحد ما يخلص.')));
  document.body.append(ov);
  const off = (p) => { if (p && ov.isConnected) info.textContent = `${p.files} ملف (${fmtSize(p.bytes)})`; };
  transferBusy.listener = off;
  return () => { transferBusy.listener = null; ov.remove(); };
}
api.on('transfer:progress', (p) => { if (transferBusy.listener) transferBusy.listener(p); });

function transferInfo(title, lines, buttons) {
  return new Promise((resolve) => {
    const close = (v) => { ov.remove(); resolve(v); };
    const ov = el('div', { class: 'askOverlay' }, el('div', { class: 'askBox' }, el('h3', {}, title),
      ...lines.map(l => el('div', { class: 'sdesc', style: 'margin:6px 0' }, l)),
      el('div', { class: 'btnrow' }, ...(buttons || [['تمام', true]]).map(([label, v, primary]) =>
        el('button', { class: primary || v === true ? 'primary' : '', onclick: () => close(v) }, label)))));
    document.body.append(ov);
  });
}

async function exportBrowserData() {
  const pw = await askText('اكتب باسورد للملف (هتحتاجه على الجهاز الجديد)', '', { type: 'password', placeholder: '4 حروف أو أرقام على الأقل' });
  if (pw == null) return;
  if (pw.length < 4) return toast('الباسورد لازم يكون 4 حروف أو أرقام على الأقل');
  const pw2 = await askText('اكتب الباسورد تاني للتأكيد', '', { type: 'password' });
  if (pw2 == null) return;
  if (pw2 !== pw) return toast('الباسوردين مش زي بعض');
  const done = transferBusy('جاري تصدير البيانات...');
  let r;
  try { r = await api.exportData(pw); } finally { done(); }
  if (!r || r.canceled) return;
  if (r.error) return toast(r.error === 'busy' ? 'في عملية نقل شغالة دلوقتي' : 'حصلت مشكلة في التصدير' + (r.detail ? ': ' + r.detail : ''));
  await transferInfo('تم تصدير البيانات ✔', [
    `الملف: ${r.file} (${fmtSize(r.size)})`,
    `فيه ${r.cookies} ملف تسجيل دخول (كوكيز) لـ ${r.partitions} حساب/عميل، و${r.passwords} كلمة سر، والتبويبات والإعدادات والمفضلة والسجل والإضافات.`,
    'انقل الملف ده للجهاز الجديد (فلاشة أو درايف)، وسطّب المتصفح هناك، وافتح الإعدادات ← نقل البيانات لجهاز تاني ← «استيراد».',
    '⚠ الملف ده فيه كل تسجيلات دخولك: ماتبعتهوش لحد وماتنساش الباسورد.'
  ]);
}

async function importBrowserData() {
  const f = await api.pickBackup();
  if (!f) return;
  if (f.error) return toast('الملف ده مش ملف بيانات متصفح العالمي');
  const when = f.time ? new Date(f.time).toLocaleString('ar-EG') : '';
  const go = await transferInfo('استيراد البيانات', [
    `الملف: ${f.name} (${fmtSize(f.size)})${when ? ' — اتعمل ' + when : ''}`,
    'كل تسجيلات الدخول والعملاء والتبويبات والإعدادات اللي على الجهاز ده هتتبدل باللي في الملف، والمتصفح هيعيد تشغيل نفسه.'
  ], [['استيراد', true, true], ['إلغاء', false]]);
  if (!go) return;
  for (;;) {
    const pw = await askText('اكتب باسورد الملف', '', { type: 'password' });
    if (pw == null) return;
    const done = transferBusy('جاري استيراد البيانات...');
    let r;
    try { r = await api.importData(f.token, pw); } finally { done(); }
    if (r && r.error === 'wrong-password') { toast('الباسورد غلط، جرّب تاني'); continue; }
    if (!r || r.error) return toast(r && r.error === 'corrupt' ? 'الملف ناقص أو بايظ. صدّره تاني من الجهاز القديم' : 'حصلت مشكلة في الاستيراد' + (r && r.detail ? ': ' + r.detail : ''));
    await transferInfo('البيانات جاهزة ✔', [
      `${r.cookies} ملف تسجيل دخول لـ ${r.partitions} حساب/عميل، و${r.passwords} كلمة سر، و${r.files} ملف بيانات مواقع.`,
      'المتصفح هيعيد تشغيل نفسه دلوقتي وهيفتح بكل حاجة.'
    ], [['إعادة التشغيل', true, true]]);
    api.relaunch();
    return;
  }
}

// بعد إعادة التشغيل: رسالة مرة واحدة بنتيجة الاستيراد
setTimeout(async () => {
  try {
    const r = await api.importResult();
    if (r) toast(r.fileError ? 'تم نقل تسجيلات الدخول، بس بعض بيانات المواقع ماتنقلتش' : `تم نقل بياناتك من الجهاز القديم ✔ (${r.cookies} تسجيل دخول)`);
  } catch { /* ignore */ }
}, 2500);
