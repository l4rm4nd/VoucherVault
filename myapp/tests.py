from decimal import Decimal

from django.contrib.auth.models import User
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone, translation

from .models import Item


class TransactionTests(TestCase):
    def setUp(self):
        # URLs are language-prefixed
        translation.activate('en')
        self.addCleanup(translation.deactivate)
        self.user = User.objects.create_user('alice', password='secret')
        self.client.force_login(self.user)
        self.item = Item.objects.create(
            user=self.user,
            type='giftcard',
            name='Gift card',
            issuer='Shop',
            redeem_code='1234',
            value=Decimal('20.00'),
            issue_date=timezone.now().date(),
            expiry_date=timezone.now().date() + timezone.timedelta(days=30),
        )
        self.url = reverse('view_item', args=[self.item.id])

    def submit(self, value, transaction_type=None):
        data = {'description': 'Test', 'value': value}
        if transaction_type:
            data['transaction_type'] = transaction_type
        return self.client.post(self.url, data)

    def values(self):
        return [t.value for t in self.item.transactions.all()]

    def test_spend_subtracts_positive_amount(self):
        self.assertRedirects(self.submit('5.00', 'spend'), self.url)
        self.assertEqual(self.values(), [Decimal('-5.00')])

    def test_add_funds_adds_positive_amount(self):
        self.assertRedirects(self.submit('5.00', 'add'), self.url)
        self.assertEqual(self.values(), [Decimal('5.00')])

    def test_signed_value_without_type_is_kept(self):
        self.submit('-5.00')
        self.assertEqual(self.values(), [Decimal('-5.00')])

    def test_negative_or_zero_amount_is_rejected(self):
        for transaction_type in ('spend', 'add'):
            for value in ('-5.00', '0'):
                with self.subTest(transaction_type=transaction_type, value=value):
                    response = self.submit(value, transaction_type)
                    self.assertTrue(response.context['form'].errors)
        self.assertEqual(self.values(), [])

    def test_unknown_type_is_rejected(self):
        self.assertTrue(self.submit('5.00', 'bogus').context['form'].errors)
        self.assertEqual(self.values(), [])

    def test_overspending_is_rejected_and_input_is_kept(self):
        response = self.submit('20.01', 'spend')
        self.assertTrue(response.context['form'].errors)
        self.assertContains(response, 'name="value" value="20.01"')
        self.assertEqual(self.values(), [])

    def test_spending_full_balance_marks_used_and_adding_funds_reverts(self):
        self.submit('20.00', 'spend')
        self.item.refresh_from_db()
        self.assertTrue(self.item.is_used)

        self.submit('10.00', 'add')
        self.item.refresh_from_db()
        self.assertFalse(self.item.is_used)

    def delete(self, transaction):
        self.client.post(reverse('delete_transaction', args=[transaction.id]))
        self.item.refresh_from_db()

    def test_deleting_spend_restores_available_status(self):
        self.submit('20.00', 'spend')
        self.delete(self.item.transactions.get())
        self.assertFalse(self.item.is_used)

    def test_deleting_one_spend_of_several_updates_status(self):
        self.submit('5.00', 'spend')
        self.submit('15.00', 'spend')
        self.item.refresh_from_db()
        self.assertTrue(self.item.is_used)
        self.delete(self.item.transactions.get(value=Decimal('-5.00')))
        self.assertFalse(self.item.is_used)

    def test_deleting_added_funds_marks_used_when_nothing_is_left(self):
        self.submit('10.00', 'add')
        self.submit('20.00', 'spend')
        self.item.refresh_from_db()
        self.assertFalse(self.item.is_used)
        self.delete(self.item.transactions.get(value=Decimal('10.00')))
        self.assertTrue(self.item.is_used)

    def test_deleting_mark_as_used_entry_restores_available_status(self):
        self.client.post(reverse('toggle_item_status', args=[self.item.id]))
        self.item.refresh_from_db()
        self.assertTrue(self.item.is_used)
        self.delete(self.item.transactions.get())
        self.assertFalse(self.item.is_used)

    def test_form_offers_both_actions(self):
        response = self.client.get(self.url)
        self.assertContains(response, 'name="transaction_type" value="spend"')
        self.assertContains(response, 'name="transaction_type" value="add"')
        self.assertContains(response, 'name="value" value=""')
