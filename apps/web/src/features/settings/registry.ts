import type { ComponentType } from 'react';
import type { Me } from '../../lib/api';
import type { IconName } from '../../ui/Icon';
import { ChatLookCard, ThemeCard } from './sections/AppearanceCard';
import { BackupCard } from './sections/BackupCard';
import { BlockedCard, ChatPrivacyCard } from './sections/ChatPrivacyCard';
import { DevicesCard } from './sections/DevicesCard';
import { DisplayPrefCard } from './sections/DisplayPrefCard';
import { IntegrationsCard } from './sections/IntegrationsCard';
import { NotificationsCard, PushCard } from './sections/NotificationsCard';
import { PrivacyCard } from './sections/PrivacyCard';
import { ProfileCard } from './sections/ProfileCard';
import { SecurityCard } from './sections/SecurityCard';
import { VaultPassphraseCard } from './sections/VaultPassphraseCard';

/**
 * The settings hub is assembled from this registry — the same pattern as the admin console.
 * Adding a setting = write a card and append one entry. Cards that need the session user or a
 * refresh after saving receive them as props; the rest ignore them.
 */
export interface SettingsSectionProps {
  me: Me;
  onSaved: () => Promise<void>;
}

export interface SettingsSection {
  id: string;
  label: string;
  icon: IconName;
  description: string;
  Cards: ComponentType<SettingsSectionProps>[];
}

export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: 'profile', label: 'Profile', icon: 'contact', description: 'How you appear to other people.', Cards: [ProfileCard] },
  { id: 'appearance', label: 'Appearance', icon: 'palette', description: 'Theme, colours, text size and names, for this browser.', Cards: [ThemeCard, ChatLookCard, DisplayPrefCard] },
  { id: 'chat', label: 'Chat', icon: 'message', description: 'Alerts, linked devices, and moving your chats.', Cards: [NotificationsCard, PushCard, DevicesCard, BackupCard] },
  { id: 'privacy', label: 'Privacy', icon: 'shield', description: 'Who sees what, blocked people, encryption and account security.', Cards: [ChatPrivacyCard, BlockedCard, PrivacyCard, SecurityCard] },
  { id: 'vault', label: 'Vault', icon: 'lock', description: 'Saved conversations and their passphrase.', Cards: [VaultPassphraseCard] },
  { id: 'integrations', label: 'Integrations', icon: 'zap', description: 'Connect other services.', Cards: [IntegrationsCard] },
];
