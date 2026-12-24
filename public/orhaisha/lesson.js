// One lesson page (draft). Preview switch, the "at 3:21" buttons, and the full-page summary reader.
(function () {
  var body = document.body;
  var sw = document.querySelectorAll('.preview-switch button');
  function setAs(as) {
    body.classList.toggle('as-visitor', as === 'visitor');
    body.classList.toggle('as-student', as === 'student');
    sw.forEach(function (b) { b.classList.toggle('on', b.dataset.as === as); });
    try { localStorage.setItem('orhaisha-preview-as', as); } catch (e) {}
  }
  sw.forEach(function (b) { b.addEventListener('click', function () { setAs(b.dataset.as); }); });
  try { var saved = localStorage.getItem('orhaisha-preview-as'); if (saved) setAs(saved); } catch (e) {}

  // "at 3:21": a student jumps to that moment; a visitor is shown where it is and the way in.
  var msg = document.getElementById('seekmsg');
  var player = document.getElementById('lp');
  document.querySelectorAll('.at-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      player.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (body.classList.contains('as-student')) {
        msg.hidden = false;
        msg.textContent = 'Plays from ' + b.dataset.at + ' once the video service is connected';
        setTimeout(function () { msg.hidden = true; }, 4000);
      } else {
        player.classList.add('pulse');
        setTimeout(function () { player.classList.remove('pulse'); }, 1200);
      }
    });
  });

  // Full-page reader for the summary (students). Read on the page only: no download, no print.
  var reader = document.getElementById('reader');
  var rb = document.getElementById('reader-body');
  var bar = document.getElementById('reader-progress');
  var openBtn = document.getElementById('open-reader');
  function open() { reader.hidden = false; document.documentElement.style.overflow = 'hidden'; rb.scrollTop = 0; bar.style.width = '0'; document.getElementById('close-reader').focus(); }
  function close() { reader.hidden = true; document.documentElement.style.overflow = ''; if (openBtn) openBtn.focus(); }
  if (openBtn) openBtn.addEventListener('click', open);
  document.getElementById('close-reader').addEventListener('click', close);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !reader.hidden) close(); });
  rb.addEventListener('scroll', function () {
    var max = rb.scrollHeight - rb.clientHeight;
    bar.style.width = (max > 0 ? (rb.scrollTop / max) * 100 : 100) + '%';
  });
  rb.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  rb.addEventListener('copy', function (e) { e.preventDefault(); });
})();
