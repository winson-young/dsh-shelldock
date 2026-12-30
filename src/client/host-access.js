import { t } from './i18n.js'
import { useCommandLibrary, DEFAULT_COMMANDS } from './command-store.js'
import { loginPayload } from './login-command.js'

export function AgentOptions({ R, api, errorText, field, configured, busy, address }) {
  const h = R.createElement
  const [probe, setProbe] = R.useState(null)
  const pending = R.useRef(null)
  R.useEffect(() => { setProbe(null); return () => pending.current?.abort() }, [address])
  async function detect() {
    const controller = new AbortController()
    pending.current?.abort()
    pending.current = controller
    setProbe({ loading:true })
    try {
      const { keys } = await api('/hosts/agent-keys', { method:'POST', body:{ address }, signal:controller.signal })
      if (!controller.signal.aborted) setProbe({ keys })
    } catch (error) { if (!controller.signal.aborted) setProbe({ error }) }
  }
  return h(R.Fragment, null,
    field('agentAddress', t('SSH Agent 地址（可选）'), { wide:true, maxLength:2048, placeholder:t('留空使用本机默认 Agent'),
      hint:t('使用运行 DSH 的电脑上的 SSH_AUTH_SOCK 或 Windows OpenSSH 管道。也可填写本机 socket 绝对路径或命名管道。') }),
    h('div', { className:'sd-field wide' },
      h('button', { type:'button', className:'sd-btn ghost', disabled:busy || probe?.loading, onClick:detect }, probe?.loading ? t('正在检测…') : t('检测并列出公钥')),
      h('small', null, t('按 Agent 顺序尝试密钥，不读取私钥文件，不转发 Agent。检测结果不保存。')),
      configured && h('small', { className:'sd-error-text' }, t('保存为 Agent 认证将清除原先保存的密码或私钥口令。')),
      probe?.error && h('span', { role:'alert', className:'sd-error-text' }, errorText(probe.error)),
      probe?.keys && h('ol', { 'aria-label':t('Agent 公钥'), style:{ maxHeight:'170px', overflow:'auto', overflowWrap:'anywhere', margin:0 } },
        probe.keys.map(({ type, fingerprint, comment }, index) => h('li', { key:index }, h('code', null, type + ' · ' + fingerprint), comment && h('bdi', null, ' · ' + comment))))))
}

export function LoginOptions({ R, api, value, update }) {
  const h = R.createElement
  const { library, error, refresh } = useCommandLibrary(R, api)
  const choices = (library?.commands ?? []).filter(c => !c.template && loginPayload(c.command, c.appendReturn))
  const selected = choices.find(c => c.id === value)
  const missing = library && value && !selected
  return h('div', { className:'sd-form-grid' },
    error && h('div', { role:'alert' }, error.message, h('button', { type:'button', className:'sd-btn', onClick:refresh }, t('重新读取'))),
    h('label', { className:'sd-field wide' }, t('登录命令'),
      h('select', { className:'sd-select', id:'sd-host-loginCommandId', value, disabled:!library, onChange:event => update('loginCommandId', event.target.value) },
        h('option', { value:'' }, t('不自动发送（默认）')),
        missing && h('option', { value, disabled:true }, t('原快捷命令不可用')),
        choices.map(item => {
          const preset = item.builtin && DEFAULT_COMMANDS.some(c => c.id === item.id && c.name === item.name && c.command === item.command)
          const name = preset ? t(item.name) : item.name || item.command.trim().split('\n')[0].slice(0, 80)
          return h('option', { key:item.id, value:item.id }, name)
        })),
      missing && h('small', { className:'sd-error-text' }, t('引用已失效，连接时会跳过。请重新选择或关闭登录命令。'))),
    h('div', { className:'sd-warn wide', role:'note' },
      selected && h('strong', null, selected.appendReturn ? t('每行发送后按回车：开') : t('每行发送后按回车：关，末行停留在终端')),
      h('p', null, t('只列出不超过 2000 个字符的普通命令。参数模板不会在登录时自动执行。')),
      h('p', null, t('在「命令」工具里管理本机快捷命令和回车选项。新连接和重连仅在首个 Shell 就绪后发送一次，新增分屏不重复发送。')),
      h('p', null, t('命令由远端 Shell 执行，不需要额外的 exec 通道。快捷命令以明文保存，请勿写入密码或令牌。'))))
}
