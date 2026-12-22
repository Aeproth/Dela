import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../App.js';

describe('Pane Client — Phase 1 Auth Screen', () => {
  it('renders minimalist Sign In and toggles cleanly to Create Account', async () => {
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Pane' })).toBeInTheDocument();
    expect(screen.getByLabelText('Username or Email')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Create Account' }));

    expect(screen.getByLabelText('Display Name')).toBeInTheDocument();
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
    const termsCheckbox = screen.getByRole('checkbox');
    expect(termsCheckbox).not.toBeChecked();
    const createBtn = screen.getByRole('button', { name: 'Create Pane Account' });
    expect(createBtn).toBeDisabled();
    fireEvent.click(termsCheckbox);
    expect(createBtn).not.toBeDisabled();
  });
});
