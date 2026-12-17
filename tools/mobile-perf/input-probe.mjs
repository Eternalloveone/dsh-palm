/**
 * Install a browser-side input probe.
 *
 * The timer begins at the actual keyboard keydown and ends when React changes
 * the send button's disabled state in response to the controlled textarea.
 * The function is intentionally self-contained so Playwright can serialize it
 * into the page with `page.evaluate(installInputLatencyProbe)`.
 */
export function installInputLatencyProbe() {
  const input = document.querySelector('textarea.chat-input')
  const button = document.querySelector('.chat-send')
  if (!(input instanceof HTMLTextAreaElement) || !(button instanceof HTMLButtonElement)) return false
  // A running chat can expose an enabled stop button even with an empty draft.
  // Only start from the empty, idle send state so a pre-enabled control cannot
  // make the observer report an immediate or unrelated transition.
  const idle = () => !button.matches('.chat-send-stop, .chat-send-queued')
  if (!button.disabled || !idle() || input.value !== '') return false

  const samples = []
  let startedAt
  const onKeyDown = event => {
    if (event.key === 'x' && !event.repeat && button.disabled && idle() && !input.value) startedAt = performance.now()
  }
  const observer = new MutationObserver(() => {
    if (startedAt === undefined || button.disabled) return
    if (idle() && input.value === 'x') samples.push(performance.now() - startedAt)
    startedAt = undefined
  })
  input.addEventListener('keydown', onKeyDown)
  observer.observe(button, { attributes: true, attributeFilter: ['disabled'] })

  window.__palmPerfInputProbe = {
    samples,
    dispose() {
      input.removeEventListener('keydown', onKeyDown)
      observer.disconnect()
      delete window.__palmPerfInputProbe
    },
  }
  return true
}
