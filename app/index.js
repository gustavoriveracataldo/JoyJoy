// Punto de entrada. En Linux la app se abre una segunda vez con --mesa: la ventana que tapa el juego
// necesita X11 para quedar encima, y el resto de la app funciona mejor en Wayland.
if (process.argv.includes('--mesa')) await import('./mesa.js')
else await import('./main.js')
