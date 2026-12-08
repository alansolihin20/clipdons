import { useRef, useState } from 'react';
import type { useChatGPTConnection } from '../hooks/useChatGPTConnection';

export function ChatGPTConnection({ connection, language, disabled }: {
  connection: ReturnType<typeof useChatGPTConnection>; language: string; disabled: boolean;
}) {
  const { status, busy, error, login, logout, select, cancel } = connection;
  const id = language === 'id';
  const loginInput = useRef<HTMLInputElement>(null);
  const [copyStatus, setCopyStatus] = useState('');
  const copyLoginUrl = async () => {
    try {
      await navigator.clipboard.writeText(connection.loginUrl);
      setCopyStatus(id ? 'URL login disalin.' : 'Login URL copied.');
    } catch {
      loginInput.current?.focus();
      loginInput.current?.select();
      setCopyStatus(id ? 'URL dipilih. Tekan ⌘C atau Ctrl+C untuk menyalin.' : 'URL selected. Press ⌘C or Ctrl+C to copy.');
    }
  };
  const [acknowledged, setAcknowledged] = useState(() => localStorage.getItem('cliploop_chatgpt_plan_notice') === 'yes');
  return <div className="chatgpt-connection">
    {status.accounts.length > 0 && <label>
      <span>{id ? 'Akun ChatGPT' : 'ChatGPT account'}</span>
      <select className="form-input" aria-label="ChatGPT account" value={status.account_id || ''}
        disabled={disabled || busy || status.pending} onChange={event => void select(event.target.value)}>
        {status.accounts.map(account => <option key={account.id} value={account.id}>{account.label}</option>)}
      </select>
    </label>}
    {status.pending ? <div className="chatgpt-account-actions">
      <span role="status">{id ? 'Selesaikan login di tab OpenAI, lalu kembali ke ClipLoop.' : 'Sign in on the OpenAI tab, then return to ClipLoop.'}</span>
      <button type="button" className="btn-secondary" disabled={disabled || busy} onClick={() => void cancel()}>{id ? 'Batalkan' : 'Cancel'}</button>
    </div> : <div className="chatgpt-account-actions">
      {(!status.connected || !status.plan_enabled) && <button type="button" className="chatgpt-signin" disabled={disabled || busy}
        onClick={() => void login(status.account_id || undefined)}>Continue with ChatGPT</button>}
      {status.connected && <>
        <span className="chatgpt-plan-status">{status.plan_enabled ? (id ? 'Menggunakan paket ChatGPT' : 'Using your ChatGPT plan') : (id ? 'Izin paket belum aktif' : 'Plan permission required')}</span>
        <button type="button" className="btn-secondary" disabled={disabled || busy} onClick={() => void logout()}>{id ? 'Putuskan' : 'Disconnect'}</button>
      </>}
      {status.accounts.length > 0 && <button type="button" className="action-link-btn" disabled={disabled || busy} onClick={() => void login(undefined, true)}>{id ? '+ Akun lain' : '+ Another account'}</button>}
    </div>}
    {status.pending && connection.loginUrl && <div className="chatgpt-login-link">
      <label htmlFor="chatgpt-login-url">{id ? 'URL login ChatGPT' : 'ChatGPT sign-in URL'}</label>
      <input ref={loginInput} id="chatgpt-login-url" className="form-input" type="text" readOnly
        value={connection.loginUrl} onFocus={event => event.currentTarget.select()} />
      <div className="chatgpt-account-actions">
        <a className="chatgpt-signin" href={connection.loginUrl} target="_blank" rel="noopener noreferrer">{id ? 'Buka halaman login' : 'Open sign-in page'}</a>
        <button type="button" className="btn-secondary" onClick={() => void copyLoginUrl()}>{id ? 'Salin URL login' : 'Copy sign-in URL'}</button>
      </div>
      <p>{id ? 'Buka halaman login atau salin URL ini ke browser pada komputer yang sama. Berlaku 10 menit.' : 'Open the sign-in page or copy this URL to a browser on the same computer. Valid for 10 minutes.'}</p>
      {copyStatus && <p role="status">{copyStatus}</p>}
    </div>}
    <p>{id ? 'Pemakaian mengikuti batas paket ChatGPT Anda.' : 'Usage shares your ChatGPT plan limits.'} <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">{id ? 'Kelola penggunaan' : 'Manage usage'}</a></p>
    {status.connected && status.plan_enabled && !acknowledged && <div className="chatgpt-welcome" role="status">
      <strong>You’re using your ChatGPT plan</strong>
      <p>{id ? 'Analisis ClipLoop menggunakan kuota paket yang sama dengan aplikasi lain yang Anda hubungkan.' : 'ClipLoop analysis shares plan usage with your other connected apps.'}</p>
      <button type="button" className="btn-secondary" onClick={() => { localStorage.setItem('cliploop_chatgpt_plan_notice', 'yes'); setAcknowledged(true); }}>Got it</button>
    </div>}
    {error && <p className="chatgpt-error" role="alert">{error}</p>}
    {status.connected && status.plan_enabled && !connection.models.length && !connection.loadingModels && <button type="button" className="btn-secondary" disabled={disabled || busy} onClick={connection.retryModels}>{id ? 'Muat ulang model' : 'Reload models'}</button>}
  </div>;
}
