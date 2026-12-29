const query = new URLSearchParams(location.search)
const form = document.querySelector('form')
const error = document.querySelector('#error')
form.server.value = query.get('server') ?? ''
error.textContent = query.get('error') ?? ''
form.addEventListener('submit', async (e) => {
  e.preventDefault()
  error.textContent = await window.setup.setServer(form.server.value)
})
