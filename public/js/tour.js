(function () {
  'use strict';

  // Short page guides. Each step points at an element with data-tour="...".
  var TOURS = {
    dashboard: {
      title: 'Welcome',
      steps: [
        {
          target: '[data-tour="dashboard-kpis"]',
          title: 'Your balance',
          text: 'See money collected and money to collect. Use the pill to switch. Below it: rooms let, paid ahead and empty.'
        },
        {
          target: '[data-tour="dashboard-payments"]',
          title: 'Payment status',
          text: 'See who is behind and the latest payments. Use the tabs to switch.'
        }
      ]
    },
    properties: {
      title: 'Properties',
      steps: [
        {
          target: '[data-tour="properties-add"]',
          title: 'Add a property',
          text: 'Start here. Add one property for each house, block or shop you manage.'
        },
        {
          target: '[data-tour="properties-list"]',
          title: 'Open a property',
          text: 'Open a property to add its rooms, edit rooms and see the rent for that place.'
        }
      ]
    },
    'property-new': {
      title: 'Add a property',
      steps: [
        {
          target: '[data-tour="property-name"]',
          title: 'Name the property',
          text: 'Use a name you know, like Njiro Flats. City and region are optional.'
        },
        {
          target: '[data-tour="property-save"]',
          title: 'Save the property',
          text: 'After you save, the property page opens. Add its rooms or units there.'
        }
      ]
    },
    property: {
      title: 'Property page',
      steps: [
        {
          target: '[data-tour="property-units"]',
          title: 'Rooms and units',
          text: 'Each room, flat or shop is one unit. A room with an active lease shows the tenant and the lease rent.'
        },
        {
          target: '[data-tour="property-add-unit"]',
          title: 'Add a room',
          text: 'Use Add unit to add one room and set its rent. Mark your own room as Not billed so it is not counted as rent.'
        }
      ]
    },
    'lease-new': {
      title: 'Start a lease',
      steps: [
        {
          target: '[data-tour="lease-who"]',
          title: 'Tenant and room',
          text: 'Choose the tenant and a vacant room. The room rent fills in for you so you can change it.'
        },
        {
          target: '[data-tour="lease-rent"]',
          title: 'Rent and dates',
          text: 'Set the rent, the rent due day and the start date. Paid up to starts at the lease start month.'
        },
        {
          target: '[data-tour="lease-save"]',
          title: 'Start the lease',
          text: 'Save to make the room occupied. Then record payments in the rent ledger.'
        }
      ]
    },
    ledger: {
      title: 'Tenants and rent',
      steps: [
        {
          target: '[data-tour="ledger-list"]',
          title: 'Each room',
          text: 'Each row shows the tenant, rent, Paid up to and unpaid rent. Tap the tenant to see payments or change the lease.'
        }
      ]
    },
    room: {
      title: 'Tenant and lease',
      steps: [
        {
          target: '[data-tour="room-status"]',
          title: 'Paid up to and unpaid rent',
          text: 'Paid up to is the last month the tenant paid. In December, November means one month unpaid.'
        },
        {
          target: '[data-tour="room-pay"]',
          title: 'Record a payment',
          text: 'Use Record payment to add money. Each full month of rent moves Paid up to one month forward.'
        },
        {
          target: '[data-tour="room-edit"]',
          title: 'Edit unpaid rent',
          text: 'Change Paid up to or type the total unpaid rent. Type 0 to clear it.'
        }
      ]
    },
    payment: {
      title: 'Record payment',
      steps: [
        {
          target: '[data-tour="payment-room"]',
          title: 'Which room paid?',
          text: 'Pick the room and tenant. You see the rent and unpaid rent before you save.'
        },
        {
          target: '[data-tour="payment-amount"]',
          title: 'How much came in?',
          text: 'Enter the total money received and the date. Add a reference like an M-Pesa code if you have one.'
        },
        {
          target: '[data-tour="payment-save"]',
          title: 'Save the payment',
          text: 'Extra money lowers old unpaid rent, or pays the next month.'
        }
      ]
    },
    reports: {
      title: 'Reports',
      steps: [
        {
          target: '[data-tour="reports-new"]',
          title: 'Create a report',
          text: 'Pick the dates and tap Show figures. Create and print report saves it for printing. Commission is 5% plus any adjustment.'
        },
        {
          target: '[data-tour="reports-list"]',
          title: 'Saved rent reports',
          text: 'Each saved report shows the rent payments for a period.'
        }
      ]
    }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = TOURS;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var root = document.querySelector('[data-tour-root]');
  var tourKey = root ? root.getAttribute('data-tour-page') : '';
  var tour = tourKey && TOURS[tourKey];
  if (!root || !tour) return;

  var STORAGE_KEY = 'rent-tours-v1';
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var steps = [];
  var index = 0;
  var active = false;
  var focusEl = null;
  var previousFocus = null;

  function readState() {
    try {
      var parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }

  function writeState(state) {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (error) {}
  }

  function mark(value) {
    var state = readState();
    state[tourKey] = value;
    writeState(state);
  }

  function clearFocus() {
    if (focusEl) focusEl.classList.remove('tour-focus');
    focusEl = null;
  }

  function render() {
    var step = steps[index];
    var stepLabel = root.querySelector('[data-tour-step]');
    var titleEl = root.querySelector('[data-tour-title]');
    var textEl = root.querySelector('[data-tour-text]');
    var backBtn = root.querySelector('[data-tour-back]');
    var nextBtn = root.querySelector('[data-tour-next]');
    if (stepLabel) stepLabel.textContent = 'Step ' + (index + 1) + ' of ' + steps.length;
    if (titleEl) titleEl.textContent = step.title;
    if (textEl) textEl.textContent = step.text;
    if (backBtn) backBtn.hidden = index === 0;
    if (nextBtn) nextBtn.textContent = index === steps.length - 1 ? 'Finish' : 'Next';
    clearFocus();
    var target = document.querySelector(step.target);
    if (target) {
      focusEl = target;
      target.classList.add('tour-focus');
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
      }
    }
  }

  function open() {
    steps = tour.steps.filter(function (step) { return Boolean(document.querySelector(step.target)); });
    if (!steps.length) return;
    index = 0;
    active = true;
    previousFocus = document.activeElement;
    root.hidden = false;
    render();
    var nextBtn = root.querySelector('[data-tour-next]');
    if (nextBtn) nextBtn.focus({ preventScroll: true });
  }

  function close(result) {
    clearFocus();
    active = false;
    root.hidden = true;
    if (result) mark(result);
    if (previousFocus && typeof previousFocus.focus === 'function' && document.contains(previousFocus)) {
      previousFocus.focus({ preventScroll: true });
    }
    previousFocus = null;
  }

  root.querySelectorAll('[data-tour-skip]').forEach(function (button) {
    button.addEventListener('click', function () { close('skipped'); });
  });

  var nextButton = root.querySelector('[data-tour-next]');
  if (nextButton) {
    nextButton.addEventListener('click', function () {
      if (index >= steps.length - 1) close('done');
      else {
        index += 1;
        render();
      }
    });
  }

  var backButton = root.querySelector('[data-tour-back]');
  if (backButton) {
    backButton.addEventListener('click', function () {
      if (index > 0) {
        index -= 1;
        render();
      }
    });
  }

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && active) close('skipped');
  });

  // "Page guide" in the account menu: open this page guide again.
  var replay = document.querySelector('[data-tour-replay]');
  if (replay) {
    replay.addEventListener('click', function () {
      var menu = replay.closest('details[open]');
      if (menu) menu.removeAttribute('open');
      open();
    });
  }

  // First visit to a page: open the guide once, unless the user skipped it before.
  var state = readState();
  if (!state[tourKey]) {
    window.setTimeout(function () { if (!active) open(); }, 650);
  }
})();
