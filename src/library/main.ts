// Word library page: live search over the words already in the page's HTML.
// Without this script the page still works; every category just stays collapsible.

const q = document.getElementById('lib-q') as HTMLInputElement;
const count = document.getElementById('lib-count')!;
const none = document.getElementById('lib-none')!;
const cats = [...document.querySelectorAll<HTMLDetailsElement>('.lib-cat')];

function update() {
  const term = q.value.trim().toLowerCase();
  let shown = 0;
  for (const cat of cats) {
    let hits = 0;
    for (const li of cat.querySelectorAll<HTMLElement>('li')) {
      const match = !term || li.dataset.t!.includes(term);
      li.hidden = !match;
      if (match) hits++;
    }
    cat.hidden = hits === 0;
    if (term) cat.open = hits > 0; // show matches while searching
    shown += hits;
  }
  none.hidden = shown > 0;
  count.textContent = term ? `${shown} word${shown === 1 ? '' : 's'} found` : '';
}

q.addEventListener('input', update);
// A link like /library#sports opens that category.
const target = location.hash.slice(1);
if (target) (document.getElementById(target) as HTMLDetailsElement | null)?.setAttribute('open', '');
