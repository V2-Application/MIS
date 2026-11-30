import { Tag, AlarmClock, PartyPopper, Megaphone } from 'lucide-react';

/* Home event kinds — icon, colour and chip tone for the Today bar. */
export const EVENT_KINDS = {
  sale:     { label: 'Sale event', icon: Tag,         color: 'text-pink-500',    tone: 'pink' },
  deadline: { label: 'Deadline',   icon: AlarmClock,  color: 'text-red-500',     tone: 'gray' },
  holiday:  { label: 'Holiday',    icon: PartyPopper, color: 'text-emerald-500', tone: 'gray' },
  info:     { label: 'Info',       icon: Megaphone,   color: 'text-indigo-500',  tone: 'gray' },
};
