/* Route loader for the app shell (App.jsx RouteFallback): the V2 red bag with a soft shimmer, a
   hairline progress sweep and "Opening page…" in Jost caps. CSS only (shell.css); with
   Performance mode or reduced motion it renders the same frame, still. */
import V2Mark from '../brand/V2Mark';
import './shell.css';

export default function PageLoader({ label = 'Opening page…' }) {
  return (
    <div role='status' aria-live='polite' aria-busy='true' className='flex flex-col items-center gap-3'>
      <span className='ck-loader-mark'><V2Mark size={44} title='' /></span>
      <span className='ck-loader-bar' aria-hidden='true' />
      <span className='ck-loader-text'>{label}</span>
    </div>
  );
}
