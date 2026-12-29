'use strict';

const express = require('express');
const { requireAuth } = require('../middleware');
const { getDashboardLedger } = require('../services/ledger');
const { monthOf } = require('../utils');

const router = express.Router();

router.get('/dashboard', requireAuth, async (req, res) => {
  const data = await getDashboardLedger(res.locals.today);
  res.render('pages/dashboard', {
    pageTitle: 'Dashboard',
    activeNav: 'dashboard',
    data,
  });
});

module.exports = router;
