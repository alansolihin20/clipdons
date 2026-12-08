import { useLanguage } from '../locales';

export function LanguageSwitcher() {
  const { language, setLanguage } = useLanguage();
  return (
    <div className="language-switcher" role="group" aria-label="Language selection">
      {(['id', 'en'] as const).map(value => (
        <button key={value} type="button" aria-pressed={language === value}
          onClick={() => setLanguage(value)} title={value === 'id' ? 'Bahasa Indonesia' : 'English'}>
          {value.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
