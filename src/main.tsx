import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './main.scss';
import './dashboard.scss';
import './datapack.scss';

const mount = document.getElementById('root');
if (!mount) throw new Error('MCSC dashboard root element is missing');

createRoot(mount).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
