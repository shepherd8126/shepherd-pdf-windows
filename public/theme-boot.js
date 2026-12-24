// The colours before the first paint. A file of its own, because the page runs no script that is written into it.
(function () { var t = localStorage.getItem('smd-theme-boot') || 'auto'; if (t === 'auto') t = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'claude' : 'light'; document.body.setAttribute('data-theme', t); })();
