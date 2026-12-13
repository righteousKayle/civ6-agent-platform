/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#0B0F14',
        panel: '#11161D',
        raised: '#161D26',
        line: '#1F2833',
        'line-strong': '#2A3542',
        text: '#E6EDF3',
        muted: '#8B98A8',
        faint: '#5A6675',
        lime: '#C6FF3D',
        'lime-deep': '#8FBF1F',
        amber: '#FFB547',
      },
      fontFamily: {
        display: ['Space Grotesk Variable', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', 'system-ui', 'sans-serif'],
        sans: ['Inter Variable', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      keyframes: {
        'pulse-ring': {
          '0%': { boxShadow: '0 0 0 0 rgba(198,255,61,0.55)' },
          '70%': { boxShadow: '0 0 0 8px rgba(198,255,61,0)' },
          '100%': { boxShadow: '0 0 0 0 rgba(198,255,61,0)' },
        },
        'fade-up': {
          '0%': { opacity: '0', transform: 'translateY(12px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'toast-in': {
          '0%': { opacity: '0', transform: 'translateY(16px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
      },
      animation: {
        'pulse-ring': 'pulse-ring 2s infinite',
        'fade-up': 'fade-up 450ms cubic-bezier(0.22,1,0.36,1) both',
        'toast-in': 'toast-in 260ms cubic-bezier(0.22,1,0.36,1) both',
      },
    },
  },
  plugins: [],
}
