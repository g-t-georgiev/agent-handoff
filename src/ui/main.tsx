import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { peopleMode } from './mode.ts';
import { PeopleApp } from './PeopleApp.tsx';
import './styles.css';

createRoot(document.getElementById('root')!).render(<StrictMode>{peopleMode ? <PeopleApp /> : <App />}</StrictMode>);
