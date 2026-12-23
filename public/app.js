'use strict';

(function () {
  const originEl = document.getElementById('origin-preview');
  if (originEl) originEl.textContent = window.location.origin;

  let activeOrderId = null;
  let activeClaimToken = null;

  async function createOrder(plan) {
    const box = document.getElementById('order-box');
    const statusEl = document.getElementById('order-status');
    box.style.display = 'block';
    statusEl.textContent = 'Creating order...';
    try {
      const res = await fetch('/api/payment/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan })
      });
      const data = await res.json();
      if (!res.ok) {
        statusEl.textContent = JSON.stringify(data, null, 2);
        return;
      }
      activeOrderId = data.orderId;
      activeClaimToken = data.claimToken;
      document.getElementById('order-id').textContent = data.orderId;
      document.getElementById('order-instructions').textContent = data.instructions;
      statusEl.textContent = JSON.stringify({
        orderId: data.orderId,
        plan: data.plan,
        priceBtc: data.priceBtc,
        expectedSats: data.expectedSats,
        btcAddress: data.btcAddress,
        status: data.status,
        expiresAt: data.expiresAt
      }, null, 2);
    } catch (err) {
      statusEl.textContent = 'Error: ' + err.message;
    }
  }

  async function checkOrder() {
    if (!activeOrderId || !activeClaimToken) return;
    const statusEl = document.getElementById('order-status');
    statusEl.textContent = 'Checking blockchain...';
    try {
      const res = await fetch('/api/payment/check-order/' + encodeURIComponent(activeOrderId), {
        headers: { 'x-claim-token': activeClaimToken }
      });
      const data = await res.json();
      statusEl.textContent = JSON.stringify(data, null, 2);
    } catch (err) {
      statusEl.textContent = 'Error checking order: ' + err.message;
    }
  }

  const buyBtn = document.getElementById('buy-pro-btn');
  if (buyBtn) buyBtn.addEventListener('click', () => createOrder('pro'));

  const checkBtn = document.getElementById('check-order-btn');
  if (checkBtn) checkBtn.addEventListener('click', checkOrder);
})();
