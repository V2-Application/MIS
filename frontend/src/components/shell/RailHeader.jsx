/* Top of the navigation column: the V2 Retail mark (red shopping bag), "V2 MIS" in Jost caps and
   the italic "Value & Variety" tagline - the masthead of a fashion store menu. Buttons: mobile
   close (onClose) and collapse/expand (onToggle), exactly as before. Styles: shell.css. */
import { ChevronsLeft, ChevronsRight, X } from 'lucide-react';
import V2Mark from '../brand/V2Mark';

export default function RailHeader({ collapsed, onClose, onToggle }) {
  if (collapsed) {
    return (
      <div className='shrink-0 flex flex-col items-center gap-2 px-1.5 pt-3 pb-2'>
        <V2Mark size={26} title='V2 Retail' />
        {onToggle && (
          <button type='button' onClick={onToggle} title='Expand sidebar' aria-label='Expand sidebar'
            className='ck-ctl hidden lg:inline-flex'>
            <ChevronsRight size={14} />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className='shrink-0 flex items-center gap-2.5 pl-4 pr-2 pt-4 pb-3'>
      <V2Mark size={30} title='' className='shrink-0' />
      <div className='min-w-0 flex-1'>
        <p className='ck-brand-name truncate'>V2 MIS</p>
        <p className='ck-brand-tag mt-1 truncate'>Value <b>&amp;</b> Variety</p>
      </div>
      {onClose && (
        <button type='button' onClick={onClose} aria-label='Close navigation' className='ck-ctl md:hidden'>
          <X size={15} />
        </button>
      )}
      {onToggle && (
        <button type='button' onClick={onToggle} title='Collapse sidebar' aria-label='Collapse sidebar'
          className='ck-ctl hidden lg:inline-flex'>
          <ChevronsLeft size={14} />
        </button>
      )}
    </div>
  );
}
