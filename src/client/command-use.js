import { t } from './i18n.js'
import { expandTemplate } from './command-template.js'

function useModal(R) {
  const ref = R.useRef(null)
  R.useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    dialog.querySelector('input:not([type=checkbox]), button')?.focus()
    return () => dialog.close()
  }, [])
  return ref
}

export function ParameterDialog({ h, R, request, stale, onCancel, onAccept }) {
  const ref = useModal(R)
  const [values, setValues] = R.useState(() => new Map())
  const { cmd, names, action } = request
  let expanded = '', message = ''
  try { expanded = expandTemplate(cmd.command, values) } catch (err) { message = err.message }
  const label = action === 'insert' ? t('仅填入') : action === 'draft' ? t('追加到共享草稿') : t('继续核对目标')
  return h('dialog', { ref, className:'xd-command-preview xd-command-params', 'aria-label':t('填写命令参数'),
    onCancel:event => { event.preventDefault(); onCancel() }, onKeyDown:event => event.stopPropagation() },
    h('header', null, h('strong', null, t('填写命令参数')), cmd.name),
    h('p', null, t('按 POSIX Shell 单引号填入，不改写模板。请勿输入凭据，转存草稿会在本机保存。')),
    names.map(name => h('label', { key:name, className:'sd-field' }, name, h('input', { className:'sd-input', type:'text', autoComplete:'off', spellCheck:false,
      value:values.get(name) ?? '', onChange:event => setValues(new Map(values).set(name, event.target.value)),
      onPaste:event => { if (/[\r\n]/.test(event.clipboardData.getData('text'))) event.preventDefault() } }))),
    h('pre', { className:'xd-command-code', dir:'ltr', 'aria-label':t('命令预览') }, expanded || cmd.command),
    h('footer', null, h('span', { role:'status' }, stale ? t('目标已变化，已停止发送。') : message),
      h('button', { type:'button', className:'sd-btn ghost', onClick:onCancel }, t('取消')),
      h('button', { type:'button', className:'sd-btn primary', disabled:!expanded || stale, onClick:() => { if (expanded && !stale) onAccept(expanded) } }, label)))
}

export function SendDialog({ h, R, request, stale, onCancel, onAccept }) {
  const ref = useModal(R)
  const [checked, setChecked] = R.useState(false)
  const { cmd, destination, production } = request
  const disabled = stale || (production && !checked)
  return h('dialog', { ref, className:'xd-command-preview', 'aria-label':t('确认发送命令'),
    onCancel:event => { event.preventDefault(); onCancel() }, onKeyDown:event => event.stopPropagation() },
    h('header', null, h('strong', null, t('确认发送命令'))),
    h('p', null, destination),
    h('pre', { className:'xd-command-code', tabIndex:0, dir:'ltr' }, cmd.command),
    h('p', null, cmd.appendReturn ? t('末行也会回车，命令可能立即执行。') : t('之前各行仍会执行，末行不回车。')),
    production && h('label', { className:'xd-production-check' }, h('input', { type:'checkbox', checked, onChange:event => setChecked(event.target.checked) }), t('我已核对生产环境的目标和命令')),
    h('footer', null, stale && h('span', { role:'status' }, t('目标已变化，已停止发送。')),
      h('button', { type:'button', className:'sd-btn ghost', onClick:onCancel }, t('取消')),
      h('button', { type:'button', className:'sd-btn primary', disabled, onClick:event => { if (!disabled && event.detail <= 1) onAccept() } }, t('确认发送'))))
}
