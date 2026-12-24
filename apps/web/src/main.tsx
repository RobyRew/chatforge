import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { applyAppearance } from './lib/appearance';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

applyAppearance();
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
