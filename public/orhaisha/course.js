// The free lessons on /orhaisha. Lesson 1 is open; Lessons 2 and 3 ask for an
// email first. The video service (Cloudflare Stream) is not connected yet, so
// pressing play shows a note instead of the video.
(() => {
  const player = document.getElementById('player');
  if (!player) return;
  const img = document.getElementById('player-img');
  const title = document.getElementById('player-title');
  const cards = document.querySelectorAll('.lesson-card');
  const clearMsg = () => player.querySelector('.player-msg')?.remove();
  const msg = (html) => {
    clearMsg();
    const d = document.createElement('div');
    d.className = 'player-msg';
    d.innerHTML = `<div>${html}</div>`;
    player.appendChild(d);
    return d;
  };
  cards.forEach((c) => c.addEventListener('click', () => {
    cards.forEach((x) => x.classList.toggle('on', x === c));
    player.dataset.lesson = c.dataset.lesson;
    img.src = c.dataset.img;
    title.textContent = c.dataset.title;
    clearMsg();
    player.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }));
  player.querySelector('.play').addEventListener('click', () => {
    if (player.dataset.lesson !== '1' && !localStorage.getItem('orhaisha-email')) {
      const d = msg(`<p>This lesson is free. Type your email to watch it, and the next one.</p>
        <form><input type="email" required placeholder="Your email" aria-label="Your email"><button class="btn" type="submit">Watch the lesson</button></form>`);
      d.querySelector('form').addEventListener('submit', (e) => {
        e.preventDefault();
        localStorage.setItem('orhaisha-email', d.querySelector('input').value.trim().toLowerCase());
        msg('<p>The lessons will play here once the video service is connected.</p>');
      });
      return;
    }
    msg('<p>The lessons will play here once the video service is connected.</p>');
  });
})();
