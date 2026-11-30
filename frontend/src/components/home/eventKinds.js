import { Tag, AlarmClock, PartyPopper, Megaphone } from 'lucide-react';

/* Home event kinds — icon, colour and chip tone for the Today bar. */
export const EVENT_KINDS = {
  sale:     { label: 'Sale event', icon: Tag,         color: 'text-neon-violet', tone: 'pink' },
  deadline: { label: 'Deadline',   icon: AlarmClock,  color: 'text-danger',      tone: 'gray' },
  holiday:  { label: 'Holiday',    icon: PartyPopper, color: 'text-success',     tone: 'gray' },
  info:     { label: 'Info',       icon: Megaphone,   color: 'text-neon-cyan',   tone: 'gray' },
};
